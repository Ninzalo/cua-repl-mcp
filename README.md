# cua-repl

Standalone MCP server that gives any MCP client (Hermes Agent, Codex CLI,
Claude, ...) a **persistent JavaScript REPL over a desktop-automation API** —
the same shape as OpenAI's Codex/ChatGPT "computer use" (`cua` API:
`getApp`, `getState`, `click` by index/token/role-name/pixels, ...), but
built from scratch on top of the open-source [cua-driver](https://github.com/trycua/cua)
as the native engine.

No dependency on the ChatGPT app bundle. macOS / Windows / Linux.

## Tools

| Tool | What it does |
|---|---|
| `js` | Execute JavaScript in a persistent REPL. Top-level `await` and `return` work; top-level `let`/`const`/`var`/`function`/`class` bindings persist across calls until `js_reset` and are redeclarable. `write()`/`console.log()` produce text, `image()` produces images. |
| `js_reset` | Drop all REPL bindings, fresh session (driver connection stays alive). |

The `js` tool description carries the full `cua` API reference — it is the
contract for the model.

## Quick start

```bash
npm install
node server.js          # stdio MCP server
```

Register with Hermes:

```bash
hermes mcp add cua \
  --command /opt/homebrew/bin/node \
  --args ~/cua-repl/server.js
hermes mcp test cua     # probe the connection
# restart Hermes to pick up the tools (mcp_cua_js, mcp_cua_js_reset)
```

## Architecture

```
MCP client (Hermes)
   │  stdio (JSON-RPC)
   ▼
server.js ── McpServer tools: js / js_reset
   │
   ├─ lib/repl.js   vm context + acorn transform
   │                (top-level await via async-IIFE wrap; persistent,
   │                 redeclarable bindings via hoisted `var` names)
   │
   ├─ lib/cua.js    the `cua` API object
   │                App = {pid, windowId} binding with getState /
   │                getScreenshot / click / typeText / pressKey / hotkey /
   │                scroll / drag / setValue / paste / verify / waitFor / query
   │
   └─ lib/driver.js persistent MCP client to cua-driver
                    (`cua-driver mcp --direct` on macOS)
```

Engine mapping:

- observation → `get_window_state` (markdown AX tree, `[N]` rows,
  `snapshot_id`, diff reads via `since:"latest"`, screenshot as image content)
- element tokens → `"<snapshot_id>:<row>"` (the driver validates staleness)
- actions → `run_steps` with one step: supports `element_token`, `x,y`
  pixels, and `{role, name, nth}` name-targeting (fresh read + stale-token
  retry built in)
- checks → `verify_state`
- launch/kill/clipboard/etc → direct driver tools via `cua.call(tool, args)`

Input is **background-first** (no cursor/focus steal — cua-driver routes
input to the target window without activation). `foreground` is an explicit
per-call escalation, never a default.

## Configuration (env)

| Var | Effect |
|---|---|
| `CUA_DRIVER_BIN` | Explicit cua-driver binary path. Default: newest `~/.hermes/tools/cua-driver-*/...`, then `cua-driver` on PATH. |

## Limitations (v0.1)

- The vm REPL is **not a security sandbox** — the `js` tool is shell-equivalent
  by design (same as Codex's node_repl). Gate it accordingly.
- macOS runs the driver with `mcp --direct` (the proxy mode expects
  `/Applications/CuaDriver.app`, which is not always present). TCC permissions
  (Accessibility, Screen Recording) must be granted to the launching process
  chain, same as any cua-driver integration.
- Computer surface only — no browser/DOM surface yet (use a browser tool or
  `cua.call` with the driver's browser tools where available).
- `selectText` / arbitrary AX secondary actions beyond the driver's `click`
  `action` parameter are not exposed.
- A `js` call that blocks synchronously (infinite loop without await) cannot
  be timed out mid-script; the timeout only fires between awaits.
- Row numbers/tokens belong to one `getState()` snapshot — re-read after
  state-changing actions (or use `{observe: true}`).

## Development

```
server.js        MCP server entry, tool schemas + descriptions
lib/repl.js      acorn transform + vm session
lib/cua.js       cua API (App class, target resolution, sinks)
lib/driver.js    cua-driver MCP client (binary discovery, reconnect, stderr ring)
```

Smoke test: launch Calculator through `js`, click 7 × 6 =, read the display
back, screenshot, `kill_app`.