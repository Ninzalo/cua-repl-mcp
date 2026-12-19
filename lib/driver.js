// Persistent MCP client connection to cua-driver (the native engine).
// Locates the driver binary, spawns `cua-driver mcp --direct` (macOS) or
// `cua-driver mcp` (elsewhere), and exposes a normalized callTool helper
// with lazy connect + one reconnect on transport death.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

function cmpVer(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

export function findDriverBin() {
  if (process.env.CUA_DRIVER_BIN && existsSync(process.env.CUA_DRIVER_BIN)) {
    return process.env.CUA_DRIVER_BIN;
  }
  // Hermes-managed installs: ~/.hermes/tools/cua-driver-<ver>-<platform>/CuaDriver.app/Contents/MacOS/cua-driver
  const base = join(homedir(), ".hermes", "tools");
  let best = null;
  let bestVer = [0, 0, 0];
  try {
    for (const d of readdirSync(base)) {
      const m = /^cua-driver-(\d+)\.(\d+)\.(\d+)/.exec(d);
      if (!m) continue;
      const ver = [+m[1], +m[2], +m[3]];
      const bin =
        process.platform === "darwin"
          ? join(base, d, "CuaDriver.app", "Contents", "MacOS", "cua-driver")
          : join(base, d, "cua-driver");
      if (cmpVer(ver, bestVer) > 0 && existsSync(bin)) {
        best = bin;
        bestVer = ver;
      }
    }
  } catch {
    /* no tools dir */
  }
  if (best) return best;
  try {
    const p = execSync("command -v cua-driver", {
      shell: "/bin/bash",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
    if (p) return p;
  } catch {
    /* not on PATH */
  }
  return "cua-driver"; // last resort; spawn will fail loudly if missing
}

// Ring buffer for driver stderr so it never blocks the child and stays
// available for error messages. Fed from transport.stderr (a PassThrough the
// SDK creates when stderr: "pipe").
class TailBuffer {
  constructor(max = 16384) {
    this.chunks = [];
    this.len = 0;
    this.max = max;
  }
  push(chunk) {
    this.chunks.push(chunk);
    this.len += chunk.length;
    while (this.len > this.max) {
      this.len -= this.chunks[0].length;
      this.chunks.shift();
    }
  }
  tail() {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export function normalizeToolResult(res) {
  const content = (res && res.content) || [];
  const texts = content.filter((c) => c.type === "text").map((c) => c.text);
  const images = content
    .filter((c) => c.type === "image")
    .map((c) => ({ data: c.data, mimeType: c.mimeType || "image/png" }));
  return {
    text: texts.join("\n"),
    images,
    structured: (res && res.structuredContent) || null,
    isError: !!(res && res.isError),
  };
}

export class Driver {
  constructor() {
    this.client = null;
    this.transport = null;
    this.stderrTail = new TailBuffer();
    this._connecting = null;
    this.bin = findDriverBin();
  }

  async ensure() {
    if (this.client) return this.client;
    if (!this._connecting) {
      this._connecting = this._connect().finally(() => {
        this._connecting = null;
      });
    }
    return this._connecting;
  }

  async _connect() {
    const command = this.bin;
    // macOS: --direct makes the MCP process own the runtime (the proxy mode
    // expects /Applications/CuaDriver.app, which is not always present).
    const args =
      process.platform === "darwin" ? ["mcp", "--direct"] : ["mcp"];
    const env = {};
    for (const k of [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "LANG",
      "LC_ALL",
      "TERM",
      "SHELL",
      "TMPDIR",
    ]) {
      if (process.env[k]) env[k] = process.env[k];
    }
    for (const [k, v] of Object.entries(process.env)) {
      if (k.startsWith("CUA_") || k.startsWith("SKY_")) env[k] = v;
    }
    const stderr = new TailBuffer();
    const transport = new StdioClientTransport({
      command,
      args,
      env,
      stderr: "pipe",
    });
    const client = new Client(
      { name: "cua-repl", version: "0.1.0" },
      { capabilities: {} }
    );
    try {
      await client.connect(transport);
    } catch (e) {
      throw new Error(
        `failed to start cua-driver (${command} ${args.join(" ")}): ${
          (e && e.message) || e
        }\nstderr tail:\n${stderr.tail().slice(-800)}`
      );
    }
    // Feed the ring buffer from the SDK's PassThrough (available immediately).
    const s = transport.stderr;
    if (s && typeof s.on === "function") {
      s.on("data", (c) => stderr.push(c));
      s.on("error", () => {});
    }
    this.client = client;
    this.transport = transport;
    this.stderrTail = stderr;
    return client;
  }

  async close() {
    try {
      await (this.client && this.client.close());
    } catch {
      /* ignore */
    }
    this.client = null;
    this.transport = null;
  }

  async call(tool, args, _retry = true) {
    const client = await this.ensure();
    let res;
    try {
      res = await client.callTool({ name: tool, arguments: args || {} });
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (
        _retry &&
        /closed|disconnected|EOF|terminated|not connected/i.test(msg)
      ) {
        await this.close().catch(() => {});
        return this.call(tool, args, false);
      }
      const tail = this.stderrTail ? this.stderrTail.tail() : "";
      throw new Error(
        `cua-driver ${tool} failed: ${msg}${
          tail ? `\nstderr tail:\n${tail.slice(-500)}` : ""
        }`
      );
    }
    const out = normalizeToolResult(res);
    if (out.isError) {
      const tail = this.stderrTail ? this.stderrTail.tail() : "";
      throw new Error(
        `cua-driver ${tool} error: ${out.text}${
          tail ? `\nstderr tail:\n${tail.slice(-500)}` : ""
        }`
      );
    }
    return out;
  }
}