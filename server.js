#!/usr/bin/env node
// cua-repl: standalone MCP server exposing a persistent JS REPL over a
// cua-style desktop-automation API (Codex-computer-use shape), powered by
// cua-driver as the native engine.
//
// Tools:
//   js       — execute JavaScript in a persistent REPL (top-level await,
//              bindings persist across calls until js_reset)
//   js_reset — drop all REPL bindings, start a fresh session
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { Driver } from "./lib/driver.js";
import { createCuaApi } from "./lib/cua.js";
import { createReplContext, runInContext } from "./lib/repl.js";

const DRIVER = new Driver();
const sinks = { text: [], image: [] };
const { cua } = createCuaApi(DRIVER, sinks);

const write = (...args) => {
  sinks.text.push(
    args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ")
  );
};

const image = (x) => {
  if (typeof x === "string") {
    if (x.startsWith("data:")) {
      const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(x);
      if (!m) throw new Error("image(): malformed data URL");
      sinks.image.push({ data: m[2], mimeType: m[1] });
      return;
    }
    const buf = readFileSync(x);
    const lower = x.toLowerCase();
    const mimeType = lower.endsWith(".jpg") || lower.endsWith(".jpeg")
      ? "image/jpeg"
      : "image/png";
    sinks.image.push({ data: buf.toString("base64"), mimeType });
    return;
  }
  if (Buffer.isBuffer(x)) {
    sinks.image.push({ data: x.toString("base64"), mimeType: "image/png" });
    return;
  }
  if (x && x.data) {
    sinks.image.push({
      data: Buffer.isBuffer(x.data) ? x.data.toString("base64") : x.data,
      mimeType: x.mimeType || "image/png",
    });
    return;
  }
  throw new Error(
    "image(): expected a file path, data URL, Buffer, or {data, mimeType}"
  );
};

const consoleShim = {
  log: write,
  info: write,
  warn: write,
  error: write,
  debug: write,
};

const globals = () => ({ cua, write, image, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), console: consoleShim });

let context = createReplContext(globals());

const server = new McpServer(
  { name: "cua-repl", version: "0.1.0" },
  {
    instructions:
      "Desktop UI automation through a persistent JavaScript REPL. Use the `js` tool; bindings persist across calls until `js_reset`. Read the js tool description for the cua API.",
  }
);

const JS_DESCRIPTION = `Execute JavaScript in a persistent REPL for desktop UI automation (Codex-style \`cua\` API) on top of cua-driver.

REPL semantics:
- Top-level \`await\` works; top-level \`return\` yields the call's value.
- Top-level \`let\`/\`const\`/\`var\`/\`function\`/\`class\` bindings PERSIST across calls until \`js_reset\`, and are redeclarable.
- Output: \`write(x)\` or \`console.log(x)\` -> text; \`image(x)\` (path | data URL | Buffer | {data, mimeType}) -> image to you.
- Static \`import\` is unavailable; use \`await import("...")\`.
- The REPL is NOT a security sandbox — treat this like shell access.

cua API:
- \`await cua.listApps()\`, \`await cua.listWindows({pid?, app?})\`, \`await cua.getState()\` -> inventory
- \`let app = await cua.getApp("Calculator" | "com.apple.calculator" | {pid, windowId?})\` — binds the app's frontmost window, launches it in the BACKGROUND if not running, and returns its initial AX state. \`{quiet: true}\` opts skips the initial state.
- \`let app = await cua.launch("Calculator")\` — launch + bind.
- App observation:
  - \`await app.getState(opts?)\` -> \`{tree, snapshot_id, ...}\`; the markdown AX tree (rows \`[N]\`) is emitted automatically unless \`{emit: false}\`. Default is a DIFF since the last read (token-efficient); \`{full: true}\` forces a full tree. \`{screenshot: true}\` also emits the screenshot; \`{query: "a|b"}\` filters rows; \`{max_elements, max_depth}\` bound the walk.
  - \`await app.getScreenshot({saveTo?})\` — screenshot only (emitted as image; \`saveTo\` also writes a file).
  - \`await app.query({name?, text?})\` — filtered tree rows.
- App actions (background-first: no cursor/focus steal; the user's real cursor never moves):
  - target \`t\`: row NUMBER from this app's latest getState(); element_token string "snapshot:N"; \`{role, name, nth?}\` (resolved against a fresh read — most stable, no prior read needed); \`[x, y]\` window pixels (only for canvas/video surfaces missing from the AX tree); omit for current focus.
  - \`await app.click(t, opts?)\`, \`app.doubleClick\`, \`app.rightClick\` — opts: \`{button, modifier, action (AX: show_menu|pick|confirm|cancel|open|show_alternate_ui), foreground, foregroundFallback, observe: true, delayMs}\`. \`observe: true\` returns a diff read after the action.
  - \`await app.typeText(text, t?)\` — into element t or current focus.
  - \`await app.pressKey("return" | "cmd+s", t?)\`, \`await app.hotkey(["cmd","s"], t?)\`.
  - \`await app.scroll(t?, "up"|"down"|"left"|"right", {amount?, by?: "line"|"page"})\`.
  - \`await app.drag([x,y], [x,y], {durationMs?})\`.
  - \`await app.setValue(t, "value")\` — set a field/slider/popup directly without opening menus.
  - \`await app.paste(text)\` — clipboard write -> paste hotkey -> restores your previous clipboard.
  - \`await app.axAction(t, "show_menu")\` — named AX action on an element.
- App checks:
  - \`await app.verify(pred | [preds], {timeoutMs?})\` / \`await app.waitFor(pred)\` — pred: \`{role?, name?, text?, gone?, value?, value_contains?, enabled?, selected?, timeout_ms?}\`.
- \`await cua.call(tool, args)\` — raw cua-driver tool passthrough (launch_app, kill_app, clipboard_read/write, get_desktop_state, health_report, bring_to_front, ...).
- \`cua.computer.target\` ("mac"|"windows"|"linux"), \`await cua.sleep(ms)\`.

Rules:
- Row numbers / tokens belong to ONE getState() snapshot — re-read after state-changing actions (or pass \`observe: true\`).
- Prefer \`{role, name}\` targeting over row numbers for stability; use pixels only when the AX tree lacks the surface.
- Actions are background by default. Escalate to \`{foreground: true}\` ONLY after a background attempt verifiably failed — it briefly activates the window.
- Verify results: after an action, check the returned state/diff shows the requested outcome before moving on.

Example:
  const app = await cua.launch("Calculator");
  await app.click({ role: "button", name: "7" });
  await app.click({ role: "button", name: "multiply" });
  await app.click({ role: "button", name: "6" });
  await app.click({ role: "button", name: "equals" });
  const st = await app.getState({ full: true });
  write(st.tree);`;

server.registerTool(
  "js",
  {
    description: JS_DESCRIPTION,
    inputSchema: {
      code: z.string().describe("JavaScript to execute (persistent REPL)."),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .optional()
        .describe("Wall-clock timeout in ms. Default 120000."),
    },
  },
  async ({ code, timeout_ms }) => {
    const timeoutMs = timeout_ms ?? 120000;
    sinks.text = [];
    sinks.image = [];
    let timer;
    try {
      const runPromise = runInContext(context, code);
      const value = await Promise.race([
        runPromise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `js call timed out after ${timeoutMs}ms (the script may still be running)`
                )
              ),
            timeoutMs
          );
        }),
      ]);
      clearTimeout(timer);
      const content = [];
      for (const t of sinks.text) content.push({ type: "text", text: t });
      for (const img of sinks.image) {
        content.push({
          type: "image",
          data: img.data,
          mimeType: img.mimeType,
        });
      }
      if (value !== undefined) {
        content.push({
          type: "text",
          text:
            typeof value === "string" ? value : JSON.stringify(value, null, 2),
        });
      }
      if (!content.length) {
        content.push({ type: "text", text: "(no output)" });
      }
      return { content };
    } catch (e) {
      clearTimeout(timer);
      const msg = (e && e.stack) || String(e);
      return {
        content: [{ type: "text", text: `error: ${msg}` }],
        isError: true,
      };
    }
  }
);

server.registerTool(
  "js_reset",
  {
    description:
      "Clear all REPL bindings (top-level let/const/var/function/class from previous js calls) and start a fresh session. The cua-driver connection stays alive.",
    inputSchema: {},
  },
  async () => {
    context = createReplContext(globals());
    return { content: [{ type: "text", text: "REPL reset." }] };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => {
    try {
      await DRIVER.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
}

main().catch((e) => {
  console.error("cua-repl server failed:", e);
  process.exit(1);
});