import assert from "node:assert/strict";
import { test } from "node:test";
import { assertSafeArgv, buildClaudeArgv, buildCodexArgv } from "./args.ts";
import { makeInput } from "./test-kit.ts";
import { AgentInputError } from "./types.ts";
import type { CodexSandbox, RunInput } from "./types.ts";

const input = (over: Partial<RunInput> = {}): RunInput => makeInput("/work", {}, over);
const SCHEMA = JSON.stringify({ type: "object" });
const readSchema = () => SCHEMA;

function flagValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

test("Claude argv always has dontAsk, user-only settings, strict MCP and a budget", () => {
  const argv = buildClaudeArgv(input(), "claude", readSchema);
  assert.equal(flagValue(argv, "--permission-mode"), "dontAsk");
  assert.equal(flagValue(argv, "--setting-sources"), "user");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.equal(flagValue(argv, "--max-budget-usd"), "3.0000");
  assert.equal(flagValue(argv, "--output-format"), "stream-json");
  assert.ok(argv.includes("--verbose"));
  assert.equal(flagValue(argv, "--settings"), "/kiln/settings.json");
  assert.ok(argv.includes(`--json-schema=${SCHEMA}`));
});

test("Claude argv keeps the mandatory flags whatever optional inputs are given", () => {
  const argv = buildClaudeArgv(
    input({
      sessionId: "6f1c2a9e-3b7d-4c55-9a1e-0d2f4b8a7c11",
      allowedTools: ["Read", "Bash(git status)"],
      disallowedTools: ["Bash(git push *)"],
      mcpConfigPath: "/kiln/mcp.json",
      appendSystemPrompt: "- starts with a dash",
    }),
    "claude",
    readSchema,
  );
  assert.equal(flagValue(argv, "--permission-mode"), "dontAsk");
  assert.equal(flagValue(argv, "--setting-sources"), "user");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(argv.includes("--allowedTools=Read,Bash(git status)"));
  assert.ok(argv.includes("--disallowedTools=Bash(git push *)"));
  assert.ok(argv.includes("--mcp-config=/kiln/mcp.json"));
  assert.ok(argv.includes("--append-system-prompt=- starts with a dash"));
});

test("the prompt never appears in argv, for either CLI", () => {
  const brief = "SECRET-BRIEF-TEXT do the thing";
  for (const argv of [buildClaudeArgv(input({ brief }), "claude", readSchema), buildCodexArgv(input({ brief }), "workspace-write")]) {
    assert.ok(!argv.some((a) => a.includes("SECRET-BRIEF-TEXT")));
  }
  assert.equal(buildCodexArgv(input(), "workspace-write").at(-1), "-");
});

test("Codex argv always has -s, --ignore-user-config and --ignore-rules", () => {
  for (const sandbox of ["workspace-write", "danger-full-access"] as const) {
    const argv = buildCodexArgv(input(), sandbox);
    assert.equal(flagValue(argv, "-s"), sandbox);
    assert.ok(argv.includes("--ignore-user-config"));
    assert.ok(argv.includes("--ignore-rules"));
    assert.ok(argv.includes("--json"));
    assert.equal(flagValue(argv, "--output-schema"), input().schemaPath);
    assert.ok(!argv.includes("-o"), "the handoff comes from stdout, not a file");
  }
});

test("no input can make either builder emit a permission bypass", () => {
  const sandboxes = ["workspace-write", "danger-full-access", "bypass", "--dangerously-bypass-approvals-and-sandbox", "read-only"];
  for (const s of sandboxes) {
    try {
      assertSafeArgv(buildCodexArgv(input(), s as CodexSandbox));
    } catch (err) {
      assert.ok(err instanceof AgentInputError);
      continue;
    }
    assert.ok(s === "workspace-write" || s === "danger-full-access", `${s} must be refused`);
  }
  const hostile: Partial<RunInput>[] = [
    { model: "--dangerously-skip-permissions" },
    { model: "x --permission-mode=bypassPermissions" },
    { appendSystemPrompt: "--dangerously-skip-permissions" },
    { allowedTools: ["--allow-dangerously-skip-permissions"] },
    { allowedTools: ["bypassPermissions"] },
    { mcpConfigPath: "/x/--dangerously-bypass-hook-trust" },
    { cwd: "--dangerously-bypass-approvals-and-sandbox" },
    { sessionId: "--dangerously-skip-permissions" },
  ];
  for (const over of hostile) {
    assert.throws(() => buildClaudeArgv(input(over), "claude", readSchema), AgentInputError, JSON.stringify(over));
    // Codex ignores the Claude-only fields; whatever it builds must be clean.
    try {
      const argv = buildCodexArgv(input(over), "workspace-write");
      assert.ok(!argv.some((a) => /dangerously|bypassPermissions/i.test(a)), JSON.stringify(over));
    } catch (err) {
      assert.ok(err instanceof AgentInputError);
    }
  }
  for (const argv of [buildClaudeArgv(input(), "claude", readSchema), buildCodexArgv(input(), "danger-full-access")]) {
    assert.ok(!argv.some((a) => /dangerously|bypassPermissions/i.test(a)));
  }
});

test("variadic tool options are one token so they cannot swallow later arguments", () => {
  const argv = buildClaudeArgv(input({ allowedTools: ["Read", "Edit"] }), "claude", readSchema);
  assert.equal(argv.filter((a) => a.startsWith("--allowedTools")).length, 1);
  assert.ok(!argv.includes("--allowedTools"));
});

test("tool entries may contain commas only inside parentheses", () => {
  assert.doesNotThrow(() => buildClaudeArgv(input({ allowedTools: ["Bash(git log a,b)"] }), "claude", readSchema));
  for (const bad of ["Read,Bash(x)", "Read,Edit", "Bash(x),Read"]) {
    assert.throws(() => buildClaudeArgv(input({ allowedTools: [bad] }), "claude", readSchema), AgentInputError, bad);
    assert.throws(() => buildClaudeArgv(input({ disallowedTools: [bad] }), "claude", readSchema), AgentInputError, bad);
  }
});

test("bad values are refused with a typed error", () => {
  for (const over of [{ budgetUsd: 0 }, { budgetUsd: Number.NaN }, { timeoutMs: 0 }, { timeoutMs: 1.5 }, { model: "" }, { model: "-m" }]) {
    assert.throws(() => buildClaudeArgv(input(over), "claude", readSchema), AgentInputError, JSON.stringify(over));
  }
  assert.throws(() => buildClaudeArgv(input({ sessionId: "nope" }), "claude", readSchema), AgentInputError);
  assert.throws(() => buildClaudeArgv(input(), "claude", () => "{not json"), AgentInputError);
  assert.throws(() => buildClaudeArgv(input(), "claude", () => "x".repeat(70_000)), AgentInputError);
});
