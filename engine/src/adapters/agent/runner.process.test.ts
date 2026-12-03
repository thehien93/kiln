import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { createClaudeRunner, createCodexRunner } from "./runner.ts";
import { fakeExec, fixture, makeInput, readRecord, scratch } from "./test-kit.ts";
import type { AgentRunner, RunInput, RunResult } from "./types.ts";

// The fake CLI is a real child process that replays event streams shaped like the pinned CLIs' output
// (hand-written from the CLIs' documented message types: no model call was made to record them).

const FAST = { killGraceMs: 60 };
const claude = () => createClaudeRunner({ exec: fakeExec(), ...FAST });
const codex = (budget: "none" | "priced" = "none") =>
  createCodexRunner({
    exec: fakeExec(),
    sandbox: "danger-full-access",
    budget:
      budget === "none"
        ? { kind: "unenforced" }
        : { kind: "usage-pricing", pricing: { inputPerMTok: 1000, cachedInputPerMTok: 100, outputPerMTok: 8000 } },
    ...FAST,
  });

async function go(runner: AgentRunner, events: string, fake: Record<string, string> = {}, over: Partial<RunInput> = {}): Promise<RunResult> {
  const s = scratch();
  try {
    const env = { FAKE_EVENTS: fixture(events), ...fake };
    return await runner.run(makeInput(s.dir, env, over));
  } finally {
    s.cleanup();
  }
}

test("Claude: a valid stream finishes with the handoff, cost, tokens and session", async () => {
  const r = await go(claude(), "claude-success.jsonl");
  assert.equal(r.exitReason, "finished");
  assert.equal(r.handoff?.summary, "Fixed the thing.");
  assert.equal(r.costUsd, 0.0421);
  assert.deepEqual(r.tokens, { input: 530, cachedInput: 410, output: 80 });
  assert.equal(r.sessionId, "6f1c2a9e-3b7d-4c55-9a1e-0d2f4b8a7c11");
  assert.equal(r.budgetEnforcement, "cli");
  assert.equal(r.exitCode, 0);
  assert.equal(r.eventCount, 5);
});

test("Codex: a valid stream finishes with the handoff from the last agent message", async () => {
  const r = await go(codex(), "codex-success.jsonl");
  assert.equal(r.exitReason, "finished");
  assert.equal(r.handoff?.agent.runtime, "codex");
  assert.equal(r.sessionId, "thread_0192");
  assert.deepEqual(r.tokens, { input: 24763, cachedInput: 24448, output: 122 });
  assert.equal(r.costUsd, undefined, "no prices were given, so no cost is invented");
  assert.equal(r.budgetEnforcement, "none");
});

test("the prompt arrives on stdin and the child gets exactly the env it was given", async () => {
  const s = scratch();
  try {
    const record = join(s.dir, "record.json");
    const env = { FAKE_EVENTS: fixture("claude-success.jsonl"), FAKE_RECORD: record, ONLY_THIS: "1" };
    await claude().run(makeInput(s.dir, env, { brief: "BRIEF with\nnewlines and -- dashes" }));
    const rec = readRecord(record);
    assert.equal(rec.stdin, "BRIEF with\nnewlines and -- dashes");
    assert.ok(!rec.argv.some((a) => a.includes("BRIEF")));
    // macOS adds __CF_USER_TEXT_ENCODING to every child itself.
    assert.deepEqual(rec.envNames.filter((n) => !n.startsWith("__CF")), ["FAKE_EVENTS", "FAKE_RECORD", "ONLY_THIS"]);
  } finally {
    s.cleanup();
  }
});

test("Claude: budget stop, schema failure, rate limit and auth failure map to their own reasons", async () => {
  const budget = await go(claude(), "claude-budget.jsonl", { FAKE_EXIT: "1" });
  assert.equal(budget.exitReason, "budget_exceeded");
  assert.equal(budget.handoff, undefined);
  assert.equal((await go(claude(), "claude-schema-fail.jsonl", { FAKE_EXIT: "1" })).exitReason, "output_invalid");
  assert.equal((await go(claude(), "claude-rate-limited.jsonl", { FAKE_EXIT: "1" })).exitReason, "rate_limited");
  const auth = await go(claude(), "claude-auth.jsonl", { FAKE_EXIT: "1" });
  assert.equal(auth.exitReason, "cli_start_failed");
  assert.match(auth.detail ?? "", /API key/);
});

test("a handoff with the wrong run id is a result with the raw text, not an exception", async () => {
  const r = await go(claude(), "claude-bad-handoff.jsonl");
  assert.equal(r.exitReason, "output_invalid");
  assert.equal(r.handoff, undefined);
  assert.match(r.detail ?? "", /handoff invalid/);
  assert.match(r.rawHandoff ?? "", /r-9999/);
});

test("Codex: turn.failed after a 429 is rate limited; a missing final event after the CLI crashed is an infra error", async () => {
  assert.equal((await go(codex(), "codex-turn-failed.jsonl", { FAKE_EXIT: "1" })).exitReason, "rate_limited");
  const crash = await go(claude(), "claude-no-final.jsonl", { FAKE_EXIT: "137" });
  assert.equal(crash.exitReason, "api_error");
  const clean = await go(claude(), "claude-no-final.jsonl");
  assert.equal(clean.exitReason, "output_invalid");
});

test("Codex budget: with prices the cost is computed and a run over budget is budget_exceeded, handoff kept", async () => {
  // fresh 315 * 1000 + cached 24448 * 100 + output 122 * 8000 = 3_735_800 -> 3.7358 USD
  const over = await go(codex("priced"), "codex-success.jsonl", {}, { budgetUsd: 1 });
  assert.equal(over.exitReason, "budget_exceeded");
  assert.equal(over.budgetEnforcement, "usage-pricing");
  assert.equal(over.costUsd?.toFixed(4), "3.7358");
  assert.equal(over.handoff?.status, "done");
  const fine = await go(codex("priced"), "codex-success.jsonl", {}, { budgetUsd: 5 });
  assert.equal(fine.exitReason, "finished");
});

test("a CLI that cannot be started is an environment failure", async () => {
  const runner = createClaudeRunner({ exec: async () => Promise.reject(new Error("docker: no such container")), ...FAST });
  const r = await runner.run(makeInput("/x", {}));
  assert.equal(r.exitReason, "cli_start_failed");
  assert.match(r.detail ?? "", /no such container/);
  const missing = createClaudeRunner({
    exec: (await import("./host-exec.ts")).createHostExec({ resolve: () => ["/nonexistent/claude-binary"] }),
    ...FAST,
  });
  const m = await missing.run(makeInput(process.cwd(), {}));
  assert.equal(m.exitReason, "cli_start_failed");
  const exit127 = await go(claude(), "claude-success.jsonl", { FAKE_MODE: "exit", FAKE_EXIT: "127", FAKE_STDERR: "claude: not found" });
  assert.equal(exit127.exitReason, "cli_start_failed");
  assert.match(exit127.stderrTail, /not found/);
});

test("Codex sandbox that cannot start under the default seccomp profile is an environment failure", async () => {
  const r = await go(codex(), "codex-sandbox.jsonl", { FAKE_EXIT: "1" });
  assert.equal(r.exitReason, "cli_start_failed");
  assert.match(r.detail ?? "", /sandbox cannot start/);
  const viaStderr = await go(codex(), "claude-no-final.jsonl", { FAKE_MODE: "exit", FAKE_EXIT: "1", FAKE_STDERR: "bwrap: No permissions to create a new namespace" });
  assert.equal(viaStderr.exitReason, "cli_start_failed");
});

test("truncated final line, huge line, invalid UTF-8 and output after the final event never crash the engine", async () => {
  const cut = await go(claude(), "claude-success.jsonl", { FAKE_MODE: "truncate" });
  assert.equal(cut.exitReason, "output_invalid");
  assert.equal(cut.invalidLines.truncated, 1);

  const huge = await go(claude(), "claude-success.jsonl", { FAKE_MODE: "hugeline" }, {});
  assert.equal(huge.exitReason, "finished", "a dropped oversized line does not stop later events");
  assert.equal(huge.invalidLines.oversized, 1);

  const utf = await go(claude(), "claude-success.jsonl", { FAKE_MODE: "badutf8" });
  assert.equal(utf.exitReason, "finished");
  assert.equal(utf.invalidLines.invalidUtf8, 1);

  const late = await go(claude(), "claude-success.jsonl", { FAKE_MODE: "trailing" });
  assert.equal(late.exitReason, "finished", "a later error result must not override the first final event");
  assert.equal(late.linesAfterFinal, 2);
  assert.equal(late.invalidLines.malformed, 1);
});

test("a stream over the size cap stops the process with output_invalid", async () => {
  const runner = createClaudeRunner({ exec: fakeExec(), maxStreamBytes: 100_000, maxLineBytes: 10_000, ...FAST });
  const s = scratch();
  try {
    const r = await runner.run(makeInput(s.dir, { FAKE_EVENTS: fixture("claude-success.jsonl"), FAKE_MODE: "hugeline" }));
    assert.equal(r.exitReason, "output_invalid");
    assert.match(r.detail ?? "", /exceeded/);
    assert.equal(r.killed, true);
  } finally {
    s.cleanup();
  }
});

test("no event within stall_timeout stops the run as stalled", async () => {
  const r = await go(claude(), "claude-success.jsonl", { FAKE_MODE: "silent" }, { stallTimeoutMs: 300 });
  assert.equal(r.exitReason, "stalled");
  assert.equal(r.killed, true);
  assert.equal(r.exitConfirmed, true);
});

test("running past timeoutMs stops the run as timed_out even while events keep coming", async () => {
  const r = await go(claude(), "claude-retries.jsonl", { FAKE_MODE: "retries" }, { timeoutMs: 400, stallTimeoutMs: 10_000 });
  assert.equal(r.exitReason, "timed_out");
});

test("API retries are not progress: a CLI retrying against a blocked network stalls as an infra error", async () => {
  const r = await go(claude(), "claude-retries.jsonl", { FAKE_MODE: "retries" }, { stallTimeoutMs: 300, timeoutMs: 10_000 });
  assert.equal(r.exitReason, "api_error");
  assert.ok(r.retryEvents >= 3, `saw ${r.retryEvents} retries`);
  assert.match(r.detail ?? "", /kept retrying/);
  const cx = await go(codex(), "codex-retries.jsonl", { FAKE_AFTER: "hang" }, { stallTimeoutMs: 300 });
  assert.equal(cx.exitReason, "api_error");
});

test("the engine abort stops the run as aborted and a process that ignores SIGTERM is killed", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 250);
  const r = await go(claude(), "claude-no-final.jsonl", { FAKE_AFTER: "ignoreterm" }, { signal: ac.signal });
  assert.equal(r.exitReason, "aborted");
  assert.equal(r.killed, true);
  assert.equal(r.exitConfirmed, true);
  assert.equal(r.signal, "SIGKILL");
  const pre = new AbortController();
  pre.abort();
  const early = await go(claude(), "claude-no-final.jsonl", { FAKE_AFTER: "hang" }, { signal: pre.signal });
  assert.equal(early.exitReason, "aborted");
});

test("a process that lingers after its final event is killed but the run still finished", async () => {
  const r = await go(claude(), "claude-success.jsonl", { FAKE_AFTER: "ignoreterm" });
  assert.equal(r.exitReason, "finished");
  assert.equal(r.killed, true);
  assert.equal(r.signal, "SIGKILL");
});

test("an env value never appears in the result, even when the CLI prints it to stdout and stderr", async () => {
  const key = "sk-ant-api03-SUPERSECRETVALUE1234567890";
  const env = { ANTHROPIC_API_KEY: key, FAKE_SECRET_VAR: "ANTHROPIC_API_KEY", FAKE_MODE: "echo-secret", FAKE_STDERR: `boot ${key}` };
  for (const runner of [claude(), codex()]) {
    const r = await go(runner, "claude-bad-handoff.jsonl", env);
    const text = JSON.stringify(r);
    assert.ok(!text.includes(key), "key leaked");
    assert.ok(text.includes("[redacted]"), "the redaction left a trace");
  }
});
