// Week 2 acceptance, I5 and spec 6.3 / 7.4 rule 6: the evaluator has no Bash and runs no code of the PR. The lists below are written
// out by hand and compared with what the engine really sends to the eval container (the argv, `--settings`, `--mcp-config`). They do
// not call `toolLists`: a tool added to the kit, or a deny entry removed, is red until a person edits this file (lesson B).
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertAppOrigin, buildEvaluatorArgv, loadEvaluatorKit, renderMcpConfig, renderNoBrowserFiles, renderSettings } from "../../src/evaluate/config.ts";

const ORIGIN = "http://kiln-app:3001";
const kit = loadEvaluatorKit();
const PW = (t: string): string => `mcp__playwright__${t}`;

const READ_ALLOW = ["Read(//work/**)", "Read(//kiln-files/**)"];
const BROWSER_ALLOWED = ["browser_navigate", "browser_navigate_back", "browser_snapshot", "browser_find", "browser_click", "browser_type", "browser_fill_form", "browser_select_option", "browser_press_key", "browser_hover", "browser_drag", "browser_wait_for", "browser_take_screenshot", "browser_console_messages", "browser_network_requests", "browser_network_request", "browser_tabs", "browser_handle_dialog", "browser_resize"];
// Every tool of the server that is not allowed: it can run code of the page (evaluate, run_code_unsafe), read or write host files (file_upload, drop), or change the session.
const BROWSER_DENIED = ["browser_evaluate", "browser_run_code_unsafe", "browser_file_upload", "browser_drop", "browser_close", "browser_emulate_media"];
const BUILTIN_DENIED = ["Bash", "BashOutput", "KillShell", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Read(//work/.git/**)", "Read(//work/.kiln/**)"];

const flag = (argv: string[], name: string): string => {
  const a = argv.find((x) => x.startsWith(`${name}=`));
  assert.ok(a !== undefined, `${name} is in the argv`);
  return a.slice(name.length + 1);
};
const sorted = (xs: readonly string[]): string[] => [...xs].sort();

const argv = buildEvaluatorArgv({ kit, model: "claude-opus-4-1", budgetUsd: 1, systemPrompt: "x" });
const settings = JSON.parse(renderSettings(kit)) as { apiKeyHelper: string; permissions: { defaultMode: string; allow: string[]; deny: string[] }; disableAllHooks: boolean; enableAllProjectMcpServers: boolean };

test("the built-in tools of the evaluator are exactly Read: no Bash, Edit, Write, NotebookEdit, WebFetch, WebSearch or Task exists for it", () => {
  const i = argv.indexOf("--tools");
  assert.ok(i > 0);
  assert.equal(argv[i + 1], "Read");
});

test("the allow list in the argv and in the settings is exactly the two read paths and the allowed browser tools, with no wildcard", () => {
  const want = sorted([...READ_ALLOW, ...BROWSER_ALLOWED.map(PW)]);
  assert.deepEqual(sorted(flag(argv, "--allowedTools").split(",")), want);
  assert.deepEqual(sorted(settings.permissions.allow), want);
  for (const e of [...flag(argv, "--allowedTools").split(","), ...settings.permissions.allow]) assert.ok(!e.includes("*") || e.startsWith("Read(//work/**") || e.startsWith("Read(//kiln-files/**"), `a wildcard in the allow list: ${e}`);
  assert.ok(!settings.permissions.allow.some((e) => /^(Bash|Edit|Write|NotebookEdit|WebFetch|WebSearch|Task|mcp__playwright(__\*)?)\b/.test(e) && !e.startsWith("mcp__playwright__browser_")), "no broad entry");
});

test("the deny list in the argv and in the settings is exactly the built-in tools and the browser tools that run code or touch files", () => {
  const want = sorted([...BUILTIN_DENIED, ...BROWSER_DENIED.map(PW)]);
  assert.deepEqual(sorted(flag(argv, "--disallowedTools").split(",")), want);
  assert.deepEqual(sorted(settings.permissions.deny), want);
});

test("the settings keep the mode, no hooks, no project MCP servers and the key helper", () => {
  assert.equal(settings.permissions.defaultMode, "dontAsk");
  assert.equal(settings.disableAllHooks, true);
  assert.equal(settings.enableAllProjectMcpServers, false);
  assert.equal(settings.apiKeyHelper, "/opt/kiln/api-key-helper");
  for (const f of ["--bare", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(argv.includes(f), f);
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "user");
  assert.ok(!argv.some((a) => /dangerously|bypass|allow-dangerously/i.test(a)), "no permission bypass flag");
});

test("the MCP config starts one server behind the guard, which is told exactly the allowed browser tools and the one origin", () => {
  const cfg = JSON.parse(renderMcpConfig(kit, ORIGIN)) as { mcpServers: Record<string, { command: string; args: string[] }> };
  assert.deepEqual(Object.keys(cfg.mcpServers), ["playwright"]);
  const a = cfg.mcpServers["playwright"]!.args;
  assert.equal(cfg.mcpServers["playwright"]!.command, "node");
  assert.equal(a[0], "/opt/kiln/kiln-mcp-guard.mjs");
  assert.deepEqual(sorted(a[a.indexOf("--allow") + 1]!.split(",")), sorted(BROWSER_ALLOWED));
  assert.equal(a[a.indexOf("--origin") + 1], ORIGIN);
  assert.ok(!a.some((x) => x === "*" || x.includes(",*") || x.includes("*,")), "no wildcard in the guard's arguments");
});

test("the contract review has no browser at all: only the read paths are allowed, every browser tool is denied, and no MCP server exists", () => {
  const review = buildEvaluatorArgv({ kit, model: "claude-opus-4-1", budgetUsd: 1, systemPrompt: "x", noBrowser: true });
  assert.equal(review[review.indexOf("--tools") + 1], "Read");
  assert.deepEqual(sorted(flag(review, "--allowedTools").split(",")), sorted(READ_ALLOW));
  assert.deepEqual(sorted(flag(review, "--disallowedTools").split(",")), sorted([...BUILTIN_DENIED, ...[...BROWSER_ALLOWED, ...BROWSER_DENIED].map(PW)]));
  const files = renderNoBrowserFiles(kit);
  assert.deepEqual(JSON.parse(files.mcp), { mcpServers: {} });
  const s = JSON.parse(files.settings) as typeof settings;
  assert.deepEqual(sorted(s.permissions.allow), sorted(READ_ALLOW));
  assert.deepEqual(sorted(s.permissions.deny), sorted([...BUILTIN_DENIED, ...[...BROWSER_ALLOWED, ...BROWSER_DENIED].map(PW)]));
});

test("the app origin must be one http://alias:port", () => {
  for (const bad of ["http://kiln-app:3001/", "https://kiln-app:3001", "http://*:3001", "http://kiln-app", "file:///etc"]) assert.throws(() => assertAppOrigin(bad), bad);
});
