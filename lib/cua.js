// The `cua` API object exposed inside the REPL.
//
// Codex-compatible shape (getApp/launch/getState/click-by-index-or-role-name),
// implemented on top of cua-driver's MCP tools:
//   - observation: get_window_state (markdown AX tree + screenshot, snapshot_id)
//   - element tokens: "<snapshot_id>:<row>" — rows are the [N] numbers in the tree
//   - actions: run_steps (single step; supports element_token, x/y pixels, and
//     {role, name, nth} name-targeting with a fresh read + stale-token retry)
//   - checks: verify_state
//
// Input is background-first by default (no cursor/focus steal); pass
// {foreground: true} only when a background attempt verifiably failed.
import { writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickWindow(wins) {
  if (!wins || !wins.length) return null;
  const onscreen = wins.filter(
    (w) => w.is_on_screen !== false && w.on_current_space !== false
  );
  const pool = onscreen.length ? onscreen : wins;
  return [...pool].sort((a, b) => (b.z_index ?? 0) - (a.z_index ?? 0))[0];
}

function isBundleId(s) {
  return /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*){1,}$/.test(s);
}

export function createCuaApi(driver, sinks) {
  // sinks: { text: string[], image: {data, mimeType}[] } — stable object the
  // server refills per js call; App methods push into it during a call.

  class App {
    constructor(pid, windowId, name) {
      this.pid = pid;
      this.windowId = windowId;
      this.name = name || null;
      this.snapshotId = null;
    }

    get label() {
      return this.name
        ? `${this.name} (pid ${this.pid}, window ${this.windowId})`
        : `pid ${this.pid}, window ${this.windowId}`;
    }

    _base() {
      return { pid: this.pid, window_id: this.windowId };
    }

    // Resolve a target to step args.
    //   number        -> row [N] from this app's latest getState() -> element_token
    //   "snap:N"      -> explicit element_token
    //   {role,name,nth} -> name-targeted (run_steps resolves it against a fresh read)
    //   [x,y]         -> window-local pixels from the latest screenshot
    //   null/undefined -> current focus / whole window
    _stepArgs(tool, t, extra = {}) {
      const base = this._base();
      if (t === null || t === undefined) return { ...base, ...extra };
      if (typeof t === "number") {
        if (!this.snapshotId) {
          throw new Error(
            `${this.label}: no snapshot yet — call getState() first to get row numbers`
          );
        }
        return { ...base, ...extra, element_token: `${this.snapshotId}:${t}` };
      }
      if (typeof t === "string") {
        if (t.includes(":")) return { ...base, ...extra, element_token: t };
        throw new Error(
          `${this.label}: unrecognized string target ${JSON.stringify(t)} — expected an element_token "snapshot:N"`
        );
      }
      if (Array.isArray(t)) {
        if (t.length !== 2 || typeof t[0] !== "number" || typeof t[1] !== "number") {
          throw new Error(`target [x, y] must be two numbers, got ${JSON.stringify(t)}`);
        }
        return { ...base, ...extra, x: t[0], y: t[1] };
      }
      if (typeof t === "object" && (t.role || t.name)) {
        const a = { ...base, ...extra };
        if (t.role) a.role = t.role;
        if (t.name) a.name = t.name;
        if (t.nth !== undefined) a.nth = t.nth;
        a.__nameTargeted = true;
        return a;
      }
      throw new Error(`bad target: ${JSON.stringify(t)}`);
    }

    async _run(tool, t, extra, opts = {}) {
      const args = this._stepArgs(tool, t, extra);
      const nameTargeted = !!args.__nameTargeted;
      delete args.__nameTargeted;
      const step = nameTargeted
        ? { [tool]: args }
        : { tool, args };
      const params = {
        ...this._base(),
        steps: [step],
        delay_ms: opts.delayMs ?? 0,
      };
      if (opts.foreground) params.delivery_mode = "foreground";
      if (opts.foregroundFallback) params.foreground_fallback = true;
      if (opts.observe) params.observe = {};
      const r = await driver.call("run_steps", params);
      for (const img of r.images) sinks.image.push(img);
      const out = r.structured ?? r.text;
      return out;
    }

    // ---- observation ----

    async getState(opts = {}) {
      const params = { ...this._base() };
      params.include_screenshot = !!opts.screenshot;
      params.since = opts.full ? undefined : (opts.since ?? "latest");
      if (opts.query) params.query = opts.query;
      if (opts.max_elements) params.max_elements = opts.max_elements;
      if (opts.max_depth) params.max_depth = opts.max_depth;
      if (opts.screenshotOnly) params.include_accessibility_tree = false;
      const r = await driver.call("get_window_state", params);
      const sc = r.structured || {};
      if (sc.snapshot_id) this.snapshotId = sc.snapshot_id;
      for (const img of r.images) sinks.image.push(img);
      const tree = sc.tree_markdown ?? r.text;
      if (opts.emit !== false && tree) sinks.text.push(tree);
      return {
        tree,
        snapshot_id: sc.snapshot_id,
        truncated: sc.truncated,
        element_count: sc.element_count,
        since_status: sc.since_status,
      };
    }

    async getScreenshot(opts = {}) {
      const r = await driver.call("get_window_state", {
        ...this._base(),
        include_accessibility_tree: false,
        include_screenshot: true,
      });
      if (!r.images.length) throw new Error(`${this.label}: driver returned no screenshot`);
      let savedTo = null;
      if (opts.saveTo) {
        writeFileSync(opts.saveTo, Buffer.from(r.images[0].data, "base64"));
        savedTo = opts.saveTo;
      }
      if (opts.emit !== false) {
        for (const img of r.images) sinks.image.push(img);
      }
      return {
        saved_to: savedTo,
        mime: r.images[0].mimeType,
        images: r.images.length,
      };
    }

    async query(q = {}) {
      const query = [q.name, q.text].filter(Boolean).join("|");
      const params = {
        ...this._base(),
        include_screenshot: false,
        include_accessibility_tree: true,
      };
      if (query) params.query = query;
      const r = await driver.call("get_window_state", params);
      const sc = r.structured || {};
      if (sc.snapshot_id) this.snapshotId = sc.snapshot_id;
      return sc.tree_markdown ?? r.text;
    }

    // ---- actions ----

    click(t, opts = {}) {
      const extra = {};
      if (opts.button) extra.button = opts.button;
      if (opts.modifier) extra.modifier = opts.modifier;
      if (opts.action) extra.action = opts.action; // AX secondary action
      return this._run("click", t, extra, opts);
    }

    doubleClick(t, opts = {}) {
      return this._run("double_click", t, {}, opts);
    }

    rightClick(t, opts = {}) {
      return this._run("right_click", t, {}, opts);
    }

    // Secondary AX action on an element: show_menu, pick, confirm, cancel,
    // open, show_alternate_ui, press.
    axAction(t, action, opts = {}) {
      return this._run("click", t, { action }, opts);
    }

    typeText(text, t, opts = {}) {
      return this._run("type_text", t, { text: String(text) }, opts);
    }

    pressKey(key, t, opts = {}) {
      const parts = String(key)
        .split("+")
        .map((s) => s.trim())
        .filter(Boolean);
      const k = parts.pop();
      const extra = parts.length ? { modifiers: parts } : {};
      return this._run("press_key", t, { key: k, ...extra }, opts);
    }

    hotkey(keys, t, opts = {}) {
      const ks = Array.isArray(keys)
        ? keys
        : String(keys)
            .split("+")
            .map((s) => s.trim())
            .filter(Boolean);
      return this._run("hotkey", t, { keys: ks }, opts);
    }

    scroll(t, direction, opts = {}) {
      const extra = {};
      if (opts.amount !== undefined) extra.amount = opts.amount;
      if (opts.by) extra.by = opts.by; // "line" | "page"
      if (t === null || t === undefined) {
        return this._run("scroll", null, { direction, ...extra }, opts);
      }
      return this._run("scroll", t, { direction, ...extra }, opts);
    }

    drag(from, to, opts = {}) {
      const extra = {
        from_x: from[0],
        from_y: from[1],
        to_x: to[0],
        to_y: to[1],
      };
      if (opts.durationMs) extra.duration_ms = opts.durationMs;
      if (opts.steps) extra.steps = opts.steps;
      if (opts.button) extra.button = opts.button;
      return this._run("drag", null, extra, opts);
    }

    setValue(t, value) {
      return this._run("set_value", t, { value: String(value) }, {});
    }

    // Clipboard write -> paste hotkey -> best-effort restore of the old text.
    async paste(text, opts = {}) {
      const modifier =
        process.platform === "darwin" ? "cmd" : process.platform === "win32" ? "ctrl" : "ctrl";
      let prev = null;
      try {
        const r = await driver.call("clipboard_read", { include_text: true });
        const sc = r.structured;
        if (sc && typeof sc.text === "string") prev = sc.text;
      } catch {
        /* restore is best-effort */
      }
      await driver.call("clipboard_write", { text: String(text) });
      await this.hotkey([modifier, "v"], opts);
      if (prev !== null) {
        try {
          await driver.call("clipboard_write", { text: prev });
        } catch {
          /* ignore */
        }
      }
    }

    // ---- checks ----

    async verify(preds, opts = {}) {
      const expect = Array.isArray(preds) ? preds : [preds];
      const params = { ...this._base(), expect };
      if (opts.timeoutMs) params.timeout_ms = opts.timeoutMs;
      const r = await driver.call("verify_state", params);
      for (const img of r.images) sinks.image.push(img);
      return r.structured ?? r.text;
    }

    async waitFor(pred, opts = {}) {
      return this.verify([pred], opts);
    }
  }

  const cua = {
    computer: {
      target:
        process.platform === "darwin"
          ? "mac"
          : process.platform === "win32"
            ? "windows"
            : "linux",
    },

    sleep,

    // Raw cua-driver tool passthrough (launch_app, kill_app, clipboard_*,
    // get_desktop_state, health_report, ...). Returns structured content when
    // present, else the text.
    async call(tool, args = {}) {
      const r = await driver.call(tool, args);
      for (const img of r.images) sinks.image.push(img);
      return r.structured ?? r.text;
    },

    async listApps() {
      const r = await driver.call("list_apps", {});
      return r.structured ?? r.text;
    },

    async listWindows(opts = {}) {
      const args = {};
      if (opts.pid) args.pid = opts.pid;
      if (opts.app) args.app = opts.app;
      const r = await driver.call("list_windows", args);
      return (r.structured && r.structured.windows) || r.text;
    },

    // Inventory snapshot: {apps, windows}.
    async getState(opts = {}) {
      const [ar, wr] = await Promise.all([
        driver.call("list_apps", {}),
        driver.call("list_windows", {}),
      ]);
      const apps = ar.structured ?? ar.text;
      const windows = (wr.structured && wr.structured.windows) || [];
      if (opts.emit !== false) {
        sinks.text.push(
          JSON.stringify({
            apps: Array.isArray(apps) ? apps.length : "(see apps payload)",
            windows: windows.length,
          })
        );
      }
      return { apps, windows };
    },

    async _bindWindow(appTarget, windowId, opts) {
      const r = await driver.call("list_windows", appTarget);
      const wins = (r.structured && r.structured.windows) || [];
      const w = windowId
        ? wins.find((x) => x.window_id === windowId) || pickWindow(wins)
        : pickWindow(wins);
      if (!w) throw new Error(`no window found for ${JSON.stringify(appTarget)}`);
      const app = new App(w.pid, w.window_id, w.app_name);
      if (!opts.quiet) await app.getState({});
      return app;
    },

    // target: "Name" | "com.apple.Bundle" | {pid, windowId?, name?}
    // Launches the app in the background if it is not running.
    async getApp(target, opts = {}) {
      if (typeof target === "string") {
        const r = await driver.call("list_windows", { app: target });
        const wins = (r.structured && r.structured.windows) || [];
        if (wins.length) {
          const w = opts.windowId
            ? wins.find((x) => x.window_id === opts.windowId) || pickWindow(wins)
            : pickWindow(wins);
          const app = new App(w.pid, w.window_id, w.app_name);
          if (!opts.quiet) await app.getState({});
          return app;
        }
        return cua.launch(target, opts);
      }
      if (target && typeof target === "object" && target.pid) {
        return cua._bindWindow(
          { pid: target.pid },
          target.windowId ?? opts.windowId,
          opts
        );
      }
      throw new Error(
        "getApp(target): pass a name/bundle-id string or {pid, windowId?}"
      );
    },

    async launch(nameOrBundle, opts = {}) {
      const args = isBundleId(nameOrBundle)
        ? { bundle_id: nameOrBundle }
        : { name: nameOrBundle };
      const r = await driver.call("launch_app", args);
      const m = /pid[= ](\d+)/.exec(r.text || "");
      const launchedPid =
        (r.structured && (r.structured.pid || (r.structured.app && r.structured.app.pid))) ||
        (m ? +m[1] : null);
      const probe = launchedPid ? { pid: launchedPid } : { app: nameOrBundle };
      for (let i = 0; i < 12; i++) {
        await sleep(350);
        const wr = await driver.call("list_windows", probe);
        const wins = (wr.structured && wr.structured.windows) || [];
        if (wins.length) {
          const w = pickWindow(wins);
          const app = new App(w.pid, w.window_id, w.app_name);
          if (!opts.quiet) await app.getState({});
          return app;
        }
      }
      throw new Error(
        `launched ${nameOrBundle} but no window appeared within ~4s`
      );
    },
  };

  return { cua, App };
}