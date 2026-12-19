// Persistent JS REPL session for the `js` tool.
//
// Semantics (mirroring Codex's node_repl):
//   - top-level `await` works
//   - top-level let/const/var/function/class bindings persist across calls
//     until reset, and are redeclarable
//   - `return` at the top level yields the call's value
//   - static `import`/`export` are rejected (use `await import("...")`)
//
// Implementation: the user code is wrapped in an async IIFE (so top-level
// await/return are legal), parsed with acorn, and the IIFE body's top-level
// declarations are rewritten: variable declarations are hoisted to `var`
// names on the vm context's global object (persistent + redeclarable) with
// their kind keywords stripped, and class declarations become
// `var Name = class Name ...`. The wrapper prefix ends in a newline, so
// user line/column numbers map 1:1 (minus one line) for error reporting.
//
// NOTE: a vm context is NOT a security sandbox. Code here can reach the host
// process through well-known escapes. Treat the `js` tool like shell access.
import vm from "node:vm";
import { parse } from "acorn";

// One line of wrapper before the user code, so user line N = wrapped line
// N+1 with unchanged columns (error mapping below).
const PREFIX = "(async () => {\n";
const SUFFIX = "\n})()";

function collectPatternNames(node, out) {
  if (!node) return;
  switch (node.type) {
    case "Identifier":
      out.add(node.name);
      break;
    case "ObjectPattern":
      for (const p of node.properties) {
        if (p.type === "RestElement") collectPatternNames(p.argument, out);
        else if (p.type === "Property") collectPatternNames(p.value, out);
      }
      break;
    case "ArrayPattern":
      for (const el of node.elements) collectPatternNames(el, out);
      break;
    case "AssignmentPattern":
      collectPatternNames(node.left, out);
      break;
    case "RestElement":
      collectPatternNames(node.argument, out);
      break;
    default:
      break;
  }
}

export function transformForPersistence(code) {
  const wrapped = `${PREFIX}${code}${SUFFIX}`;
  let ast;
  try {
    ast = parse(wrapped, {
      ecmaVersion: "latest",
      sourceType: "script",
    });
  } catch (e) {
    const loc = e && e.loc;
    const line = loc ? Math.max(1, loc.line - 1) : null; // map back to user code
    const err = new Error(
      `syntax error: ${e.message}${line ? ` (line ${line}${loc && loc.column !== null ? `, column ${loc.column}` : ""})` : ""}`
    );
    err.code = "EPARSE";
    throw err;
  }

  // Locate the async IIFE body: Program -> ExpressionStatement -> CallExpression -> ArrowFunctionExpression -> BlockStatement
  let userStmts = null;
  const exprStmt = ast.body[0];
  if (
    exprStmt &&
    exprStmt.type === "ExpressionStatement" &&
    exprStmt.expression &&
    exprStmt.expression.type === "CallExpression" &&
    exprStmt.expression.callee &&
    exprStmt.expression.callee.type === "ArrowFunctionExpression" &&
    exprStmt.expression.callee.body &&
    exprStmt.expression.callee.body.type === "BlockStatement"
  ) {
    userStmts = exprStmt.expression.callee.body.body;
  }
  if (!userStmts) {
    throw new Error("internal error: could not locate REPL wrapper body");
  }

  const names = new Set();
  const edits = [];
  for (const stmt of userStmts) {
    if (stmt.type === "ImportDeclaration") {
      throw new Error(
        'static import is not available in the REPL; use: const m = await import("...")'
      );
    } else if (
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration" ||
      stmt.type === "ExportAllDeclaration"
    ) {
      throw new Error(
        "export is not available in the REPL; just assign to a top-level binding"
      );
    } else if (stmt.type === "VariableDeclaration") {
      for (const d of stmt.declarations) collectPatternNames(d.id, names);
      const m = /^(let|const|var)\s+/.exec(wrapped.slice(stmt.start));
      if (m) edits.push([stmt.start, stmt.start + m[0].length, ""]);
    } else if (stmt.type === "ClassDeclaration" && stmt.id) {
      // `class Foo extends Bar {` -> `var Foo = class Foo extends Bar {`
      const head = wrapped.slice(stmt.start, stmt.body.start);
      edits.push([
        stmt.start,
        stmt.body.start,
        `var ${stmt.id.name} = class ${head.replace(/^class\s+/, "")}`,
      ]);
    }
  }

  let out = wrapped;
  for (const [s, e, t] of edits.sort((a, b) => b[0] - a[0])) {
    out = out.slice(0, s) + t + out.slice(e);
  }
  // Hoist inline (no newline) so the user code stays on wrapped line 2.
  const hoist = names.size ? `var ${[...names].join(",")}; ` : "";
  return hoist + out;
}

export function createReplContext(globals) {
  const ctxObj = Object.assign({}, globals);
  return vm.createContext(ctxObj);
}

export function runInContext(context, code) {
  const script = transformForPersistence(code);
  let result;
  try {
    result = vm.runInContext(script, context, {
      filename: "cua-repl.js",
      displayErrors: true,
    });
  } catch (e) {
    // Compile/transform errors surface here; async errors reject the promise.
    throw e;
  }
  // The IIFE promise is the completion value; awaiting it surfaces async errors.
  if (result && typeof result.then === "function") {
    return result.then(
      (v) => v,
      (e) => {
        throw e;
      }
    );
  }
  return Promise.resolve(result);
}