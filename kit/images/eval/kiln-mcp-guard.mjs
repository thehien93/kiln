// Second layer between the CLI and @playwright/mcp (spec 7.1 G2). The server cannot switch off its code-running
// tools, so this relay lets only an explicit allowlist through, in both directions:
//   - `tools/list` answers keep only allowed tools (a tool a later version adds is hidden by default);
//   - `tools/call` for any other name is answered with an error and never reaches the server;
//   - a `url` argument of an allowed tool must be on the app origin (`--origin`): this also stops `chrome://`,
//     which the browser itself opens even when every network layer is closed.
// Usage: node kiln-mcp-guard.mjs --allow a,b,c --origin http://host:port --cwd /dir -- <server command> <args...>
//   - only `initialize`, `ping`, `notifications/*`, `tools/list` and `tools/call` go to the server; any other request
//     (resources, prompts, completion, logging, tasks...) is refused, and a request FROM the server (sampling, roots,
//     elicitation) is refused too, so the server cannot ask the CLI for anything;
//   - the server gets an explicit env without any proxy variable: the slot proxy is for the CLI (the model API), and the
//     browser must not inherit it (it could then reach every host the proxy allows).
// MCP over stdio is one JSON message per line. A line that is not a JSON object is dropped (fail closed).
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const opts = argv.slice(0, sep);
const cmd = argv.slice(sep + 1);
let allow = null;
let cwd = "/tmp";
let origin = null;
for (let i = 0; i < opts.length; i += 2) {
  if (opts[i] === "--allow") allow = new Set(opts[i + 1].split(",").filter(Boolean));
  else if (opts[i] === "--cwd") cwd = opts[i + 1];
  else if (opts[i] === "--origin") origin = opts[i + 1];
}
if (sep < 0 || cmd.length === 0 || allow === null || origin === null) {
  process.stderr.write("usage: kiln-mcp-guard.mjs --allow a,b --origin http://host:port --cwd dir -- command args\n");
  process.exit(2);
}
mkdirSync(cwd, { recursive: true });
function serverEnv() {
  const keep = ["PATH", "HOME", "LANG", "PLAYWRIGHT_BROWSERS_PATH", "TMPDIR"];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}
const FORWARD = new Set(["initialize", "ping", "tools/list", "tools/call"]);
const child = spawn(cmd[0], cmd.slice(1), { cwd, stdio: ["pipe", "pipe", "inherit"], env: serverEnv() });
const listIds = new Set();
function onOrigin(url) {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).origin === origin && /^https?:\/\//.test(url);
  } catch {
    return false;
  }
}
const parse = (line) => {
  try {
    const m = JSON.parse(line);
    return typeof m === "object" && m !== null && !Array.isArray(m) ? m : null;
  } catch {
    return null;
  }
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = parse(line);
  if (m === null) return;
  if (m.method !== undefined) {
    const ok = FORWARD.has(m.method) || (typeof m.method === "string" && m.method.startsWith("notifications/") && m.id === undefined);
    if (!ok) {
      if (m.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not allowed for the evaluator" } })}\n`);
      return;
    }
  }
  if (m.method === "tools/list" && m.id !== undefined) listIds.add(JSON.stringify(m.id));
  if (m.method === "tools/call") {
    const name = m.params && typeof m.params.name === "string" ? m.params.name : "";
    const reject = (message) => {
      if (m.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message } })}\n`);
    };
    if (!allow.has(name)) return reject(`tool ${JSON.stringify(name.slice(0, 80))} is not allowed for the evaluator`);
    const url = m.params.arguments && typeof m.params.arguments === "object" ? m.params.arguments.url : undefined;
    if (url !== undefined && !onOrigin(url)) return reject(`url is not on the app origin ${origin}`);
  }
  child.stdin.write(`${JSON.stringify(m)}\n`);
}).on("close", () => child.stdin.end());
createInterface({ input: child.stdout }).on("line", (line) => {
  const m = parse(line);
  if (m === null) return;
  if (m.method !== undefined) {
    // From the server: notifications pass; a request (sampling, roots, elicitation) is answered with an error and not shown to the CLI.
    if (m.id === undefined) process.stdout.write(`${JSON.stringify(m)}\n`);
    else child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not allowed" } })}\n`);
    return;
  }
  if (m.id !== undefined && m.result && Array.isArray(m.result.tools) && listIds.delete(JSON.stringify(m.id))) {
    m.result.tools = m.result.tools.filter((t) => t && allow.has(t.name));
  }
  process.stdout.write(`${JSON.stringify(m)}\n`);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
process.on("SIGTERM", () => child.kill("SIGTERM"));
