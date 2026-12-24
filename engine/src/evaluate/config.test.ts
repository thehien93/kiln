import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertSafeArgv } from "../adapters/agent/index.ts";
import { AGENT_INSTRUCTION_GLOBS, compileGlobSet, matchGuardrail } from "../guardrails/index.ts";
import { EVAL_FILES, assertAppOrigin, buildEvaluatorArgv, loadEvaluatorKit, renderMcpConfig, renderPlaywrightConfig, renderSettings, toolLists } from "./config.ts";
import { EvaluateFailure } from "./errors.ts";
import { EVAL_IMAGE_DIR } from "./image.ts";

const kit = loadEvaluatorKit();
const ORIGIN = "http://kiln-app:8080";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const text = (p: string): string => readFileSync(`${ROOT}${p}`, "utf8");

test("every tool the kit names has a decision and a reason; the denied ones are the ones that run code, read files or leave the origin", () => {
  for (const [n, r] of Object.entries(kit.tools.tools)) {
    assert.equal(typeof r.allow, "boolean", n);
    assert.ok(r.reason.length >= 10, `${n} has a reason`);
  }
  const denied = Object.entries(kit.tools.tools).filter(([, r]) => !r.allow).map(([n]) => n).sort();
  assert.deepEqual(denied, ["browser_close", "browser_drop", "browser_emulate_media", "browser_evaluate", "browser_file_upload", "browser_run_code_unsafe"]);
  assert.deepEqual(kit.tools.builtin, ["Read"], "Glob and Grep are not tools of CLI 2.1.335: a name that is not a tool is not listed");
});

test("settings: an allowlist of read tools and the MCP tools, with Bash, Edit, Write and the net denied by name as well", () => {
  const s = JSON.parse(renderSettings(kit)) as { permissions: { allow: string[]; deny: string[]; defaultMode: string }; disableAllHooks: boolean; enableAllProjectMcpServers: boolean; apiKeyHelper: string };
  assert.equal(s.permissions.defaultMode, "dontAsk");
  assert.ok(s.disableAllHooks && !s.enableAllProjectMcpServers);
  assert.equal(s.apiKeyHelper, "/opt/kiln/api-key-helper");
  for (const t of ["Bash", "Edit", "MultiEdit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Task"]) assert.ok(s.permissions.deny.includes(t), t);
  assert.ok(!s.permissions.allow.some((a) => /^(Bash|Edit|Write)/.test(a)));
  assert.ok(s.permissions.allow.includes("mcp__playwright__browser_navigate"));
  assert.ok(!s.permissions.allow.includes("mcp__playwright__browser_evaluate") && s.permissions.deny.includes("mcp__playwright__browser_evaluate"));
  assert.ok(s.permissions.deny.includes("Read(//work/.git/**)"));
  assert.ok(s.permissions.allow.includes("Read(//kiln-files/**)"), "the file list outside the checkout");
  assert.ok(!JSON.stringify(s).includes("Glob") && !JSON.stringify(s).includes("Grep"));
  const lists = toolLists(kit);
  assert.equal(lists.mcpAllow.length, Object.values(kit.tools.tools).filter((r) => r.allow).length);
});

test("argv: the flags that keep the PR's files from loading, the verdict schema, and no key, no brief, no shell string", () => {
  const argv = buildEvaluatorArgv({ kit, model: "claude-opus-4-1", budgetUsd: 2, systemPrompt: "BASE" });
  for (const f of ["-p", "--bare", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(argv.includes(f), f);
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "user");
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(argv[argv.indexOf("--tools") + 1], "Read");
  assert.equal(argv[argv.indexOf("--mcp-config") + 1], EVAL_FILES.mcp);
  assert.equal(argv[argv.indexOf("--settings") + 1], EVAL_FILES.settings);
  assert.ok(argv.some((a) => a.startsWith("--json-schema=") && a.includes('"decision"')));
  assert.ok(argv.includes("--append-system-prompt=BASE"));
  assert.doesNotThrow(() => assertSafeArgv(argv));
  for (const bad of ["", "a b", "x\n", "-evil", "m".repeat(200)]) assert.throws(() => buildEvaluatorArgv({ kit, model: bad, budgetUsd: 1, systemPrompt: "x" }), (e: unknown) => e instanceof EvaluateFailure && e.code === "evaluator_model_unknown", JSON.stringify(bad));
  for (const b of [0, -1, NaN, Infinity * 0]) assert.throws(() => buildEvaluatorArgv({ kit, model: "m", budgetUsd: b, systemPrompt: "x" }), (e: unknown) => e instanceof EvaluateFailure && e.code === "model_config");
});

test("the browser is held to one origin by its config, and a bad origin is refused before a container starts", () => {
  const pw = JSON.parse(renderPlaywrightConfig(kit, ORIGIN)) as { browser: { launchOptions: { args: string[]; proxy: { server: string; bypass: string } } }; network: { allowedOrigins: string[] }; webmcp: boolean };
  assert.deepEqual(pw.network.allowedOrigins, [ORIGIN]);
  assert.equal(pw.webmcp, false);
  assert.equal(pw.browser.launchOptions.proxy.server, "http://127.0.0.1:9");
  assert.equal(pw.browser.launchOptions.proxy.bypass, "kiln-app");
  assert.ok(pw.browser.launchOptions.args.includes("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE kiln-app"));
  const mcp = JSON.parse(renderMcpConfig(kit, ORIGIN)) as { mcpServers: Record<string, { command: string; args: string[] }> };
  const a = mcp.mcpServers["playwright"]!.args;
  assert.equal(a[a.indexOf("--origin") + 1], ORIGIN);
  assert.ok(!a[a.indexOf("--allow") + 1]!.split(",").some((t) => ["browser_evaluate", "browser_run_code_unsafe", "browser_file_upload"].includes(t)));
  for (const bad of ["https://kiln-app:8080", "http://kiln-app", "http://kiln-app:8080/", "http://kiln-app:99999", "http://a.b:80", "http://kiln-app:8080@evil:80", "file:///etc", "", "http://app:8080\nx"]) {
    assert.throws(() => assertAppOrigin(bad), EvaluateFailure, JSON.stringify(bad));
    assert.throws(() => renderMcpConfig(kit, bad), EvaluateFailure);
  }
});

test("the eval image and the runner image pin the same Claude CLI; the npm tree is pinned by a lockfile with an integrity hash on every package", () => {
  const ver = (p: string): string | undefined => /^ARG CLAUDE_VERSION=(\S+)$/m.exec(text(p))?.[1];
  assert.equal(ver("kit/images/eval/Dockerfile"), ver("kit/images/runner/Dockerfile"));
  assert.match(ver("kit/images/eval/Dockerfile") ?? "", /^\d+\.\d+\.\d+$/);
  const d = text("kit/images/eval/Dockerfile");
  assert.match(d, /^FROM node:[\w.-]+@sha256:[0-9a-f]{64}/m);
  const pkg = JSON.parse(text("kit/images/eval/npm/package.json")) as { dependencies: Record<string, string> };
  assert.equal(pkg.dependencies["@anthropic-ai/claude-code"], ver("kit/images/eval/Dockerfile"), "package.json, Dockerfile and runner agree");
  for (const [n, v] of Object.entries(pkg.dependencies)) assert.match(v, /^\d+\.\d+\.\d+$/, `${n} is an exact version`);
  const lock = JSON.parse(text("kit/images/eval/npm/package-lock.json")) as { lockfileVersion: number; packages: Record<string, { version?: string; integrity?: string; resolved?: string; link?: boolean }> };
  assert.ok(lock.lockfileVersion >= 3);
  const entries = Object.entries(lock.packages).filter(([k]) => k !== "");
  assert.ok(entries.length >= 10);
  for (const [k, v] of entries) {
    assert.match(v.integrity ?? "", /^sha512-[A-Za-z0-9+/=]{20,}$/, `${k} has an integrity hash`);
    assert.ok(v.link !== true && (v.resolved === undefined || v.resolved.startsWith("https://registry.npmjs.org/")), `${k} comes from the registry`);
  }
  assert.equal(lock.packages["node_modules/@anthropic-ai/claude-code"]?.version, ver("kit/images/eval/Dockerfile"));
  assert.match(lock.packages["node_modules/@playwright/mcp"]?.version ?? "", /^0\.0\.88$/);
  assert.match(d, /npm ci --ignore-scripts --no-fund --no-audit/);
  assert.ok(!/npm (install|i|pack)\b/.test(d.replace(/#.*$/gm, "")), "nothing is installed outside the lockfile");
  assert.ok(!/(npm|pnpm) (install|i)\b[^\n]*(\.\/|\/work|package\.json)/.test(d.replace(/#.*$/gm, "")), "nothing from the product repo is installed in it");
  assert.ok(!d.includes("COPY . "));
  assert.ok(EVAL_IMAGE_DIR.endsWith("kit/images/eval/"));
});

test("the new kit paths are guardrail paths, and the instruction files of a PR stay guarded", () => {
  const set = compileGlobSet(text(".kiln/guardrail-paths").split("\n").filter((l) => l.trim() !== "" && !l.startsWith("#")));
  for (const p of ["kit/images/eval/Dockerfile", "kit/images/eval/kiln-mcp-guard.mjs", "kit/settings/evaluator.json", "kit/settings/evaluator-tools.json"]) assert.ok(matchGuardrail(set, p) !== undefined, p);
  const ins = compileGlobSet(AGENT_INSTRUCTION_GLOBS);
  for (const p of ["CLAUDE.md", "sub/AGENTS.md", ".claude/skills/x/SKILL.md", ".mcp.json"]) assert.ok(matchGuardrail(ins, p) !== undefined, p);
});
