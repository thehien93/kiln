import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createClaudeRunner, createCodexRunner } from "./runner.ts";
import { derive, fakeExec, fixture, makeInput, readRecord, scratch } from "./test-kit.ts";
import type { AgentRunner, ExecFn, RunInput, RunResult } from "./types.ts";

// The fake CLI is a real child process that replays captures of the real CLIs (Claude Code 2.1.336 and
// codex-cli 0.173.0 against a local mock API, see fixtures/capture/README.md) and misbehaves on request.
const C = (m: string) => `claude-2.1.336-${m}.jsonl`;
const X = (m: string) => `codex-0.173.0-${m}.jsonl`;

const swap = (from: string, to: string) => (ls: string[]) => ls.map((l) => l.replaceAll(from, to));
const BAD_RUN = derive(C("success"), (ls) => swap('\\"run_id\\":\\"r-0001', '\\"run_id\\":\\"r-9999')(swap('"run_id":"r-0001"', '"run_id":"r-9999"')(ls)));
const NO_FINAL = derive(C("success"), (ls) => ls.slice(0, -1));
const CLAUDE_RETRIES = derive(C("529"), (ls) => ls.slice(0, 2));
const CODEX_RETRIES = derive(X("429"), (ls) => ls.slice(0, 4));
// Not a capture: the real CLIs only print this when a tool call runs in a container with Docker's default seccomp profile.
const SANDBOX = derive(X("success"), (ls) => [
  ...ls.slice(0, 3),
  JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", aggregated_output: "bwrap: No permissions to create a new namespace", exit_code: 1, status: "failed" } }),
]);

const FAST = { killGraceMs: 60 };
// Tests that wait for a real SIGTERM -> SIGKILL escalation need the grace to outlast a loaded machine: after
// SIGKILL the supervisor waits one more grace for the exit, and gives up (no signal, exit unconfirmed) if it is late.
const ESCALATION = { killGraceMs: 1500 };
// A run that must end by the CLI's own exit: the grace is never reached unless the CLI lingers, so a slow machine
// cannot turn a normal exit into a kill (exitCode null). Only the lingering test below needs the kill to happen.
const NATURAL_EXIT = { killGraceMs: 25_000 };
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

/** Calls `fn` once the fake CLI has written its record, which it does after installing its signal handlers. */
function onceStarted(record: string, fn: () => void): () => void {
  const poll = setInterval(() => {
    if (!existsSync(record)) return;
    try {
      JSON.parse(readFileSync(record, "utf8"));
    } catch {
      return; // half-written
    }
    clearInterval(poll);
    fn();
  }, 10);
  return () => clearInterval(poll);
}

async function go(
  runner: AgentRunner,
  events: string,
  fake: Record<string, string> = {},
  over: Partial<RunInput> = {},
  started?: (record: string) => void,
  deadlineMs = GO_DEADLINE_MS,
): Promise<RunResult> {
  const s = scratch();
  const record = join(s.dir, "pid-record.json");
  let timer: NodeJS.Timeout | undefined;
  const stopWatching = started === undefined ? undefined : onceStarted(record, () => started(record));
  try {
    const env = { FAKE_EVENTS: events.startsWith("/") ? events : fixture(events), FAKE_RECORD: record, ...fake };
    // Own deadline: if a run never settles (for example SIGKILL is never sent) the test fails cleanly and the
    // child it left behind is killed, instead of the whole suite hanging.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`run did not settle within ${deadlineMs} ms`)), deadlineMs);
    });
    return await Promise.race([runner.run(makeInput(s.dir, env, over)), deadline]);
  } catch (err) {
    killLeftover(record);
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    stopWatching?.();
    s.cleanup();
  }
}

const GO_DEADLINE_MS = 30_000;

/** Only called after the deadline hit, when the child is known to still be around. */
function killLeftover(record: string): void {
  try {
    process.kill(readRecord(record).pid, "SIGKILL");
  } catch {
    // never started, or already gone
  }
}

test("Claude: a valid stream finishes with the handoff, cost, tokens and session", async () => {
  const r = await go(createClaudeRunner({ exec: fakeExec(), ...NATURAL_EXIT }), C("success"));
  assert.equal(r.exitReason, "finished");
  assert.equal(r.handoff?.summary, "ok");
  assert.ok(Math.abs((r.costUsd ?? 0) - 0.00105) < 1e-9);
  assert.deepEqual(r.tokens, { input: 100, cachedInput: 0, output: 50 });
  assert.equal(r.sessionId, "00000000-0000-4000-8000-000000000001");
  assert.equal(r.budgetEnforcement, "cli");
  assert.equal(r.exitCode, 0);
  assert.equal(r.eventCount, 4);
});

test("Codex: a valid stream finishes with the handoff from the last agent message", async () => {
  const r = await go(codex(), X("success"));
  assert.equal(r.exitReason, "finished");
  assert.equal(r.handoff?.agent.runtime, "codex");
  assert.equal(r.sessionId, "00000000-0000-4000-8000-000000000001");
  assert.deepEqual(r.tokens, { input: 1000, cachedInput: 500, output: 50 });
  assert.equal(r.costUsd, undefined, "no prices were given, so no cost is invented");
  assert.equal(r.budgetEnforcement, "none");
});

test("the prompt arrives on stdin and the child gets exactly the env it was given", async () => {
  const s = scratch();
  try {
    const record = join(s.dir, "record.json");
    const env = { FAKE_EVENTS: fixture(C("success")), FAKE_RECORD: record, ONLY_THIS: "1" };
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
  const budget = await go(claude(), C("budget"), { FAKE_EXIT: "1" });
  assert.equal(budget.exitReason, "budget_exceeded");
  assert.equal(budget.handoff, undefined);
  assert.equal((await go(claude(), C("badso"), { FAKE_EXIT: "1" })).exitReason, "output_invalid");
  assert.equal((await go(claude(), C("429"), { FAKE_EXIT: "1" })).exitReason, "rate_limited");
  const auth = await go(claude(), C("401"), { FAKE_EXIT: "1" });
  assert.equal(auth.exitReason, "cli_start_failed");
  assert.match(auth.detail ?? "", /API key/);
});

test("a handoff with the wrong run id is a result with the raw text, not an exception", async () => {
  const r = await go(claude(), BAD_RUN);
  assert.equal(r.exitReason, "output_invalid");
  assert.equal(r.handoff, undefined);
  assert.match(r.detail ?? "", /handoff invalid/);
  assert.match(r.rawHandoff ?? "", /r-9999/);
});

test("Codex: turn.failed after a 429 is rate limited; a missing final event after the CLI crashed is an infra error", async () => {
  assert.equal((await go(codex(), X("429"), { FAKE_EXIT: "1" })).exitReason, "rate_limited");
  const crash = await go(claude(), NO_FINAL, { FAKE_EXIT: "137" });
  assert.equal(crash.exitReason, "api_error");
  const clean = await go(claude(), NO_FINAL);
  assert.equal(clean.exitReason, "output_invalid");
});

test("Codex budget: with prices the cost is computed and a run over budget is budget_exceeded, handoff kept", async () => {
  // fresh 500 * 1000 + cached 500 * 100 + output 50 * 8000 = 950_000 -> 0.95 USD
  const over = await go(codex("priced"), X("success"), {}, { budgetUsd: 0.5 });
  assert.equal(over.exitReason, "budget_exceeded");
  assert.equal(over.budgetEnforcement, "usage-pricing");
  assert.equal(over.costUsd?.toFixed(4), "0.9500");
  assert.equal(over.handoff?.status, "done");
  const fine = await go(codex("priced"), X("success"), {}, { budgetUsd: 5 });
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
  const exit127 = await go(claude(), C("success"), { FAKE_MODE: "exit", FAKE_EXIT: "127", FAKE_STDERR: "claude: not found" });
  assert.equal(exit127.exitReason, "cli_start_failed");
  assert.match(exit127.stderrTail, /not found/);
});

test("Codex sandbox that cannot start under the default seccomp profile is an environment failure", async () => {
  const r = await go(codex(), SANDBOX, { FAKE_EXIT: "1" });
  assert.equal(r.exitReason, "cli_start_failed");
  assert.match(r.detail ?? "", /sandbox cannot start/);
  const viaStderr = await go(codex(), NO_FINAL, { FAKE_MODE: "exit", FAKE_EXIT: "1", FAKE_STDERR: "bwrap: No permissions to create a new namespace" });
  assert.equal(viaStderr.exitReason, "cli_start_failed");
});

test("truncated final line, huge line, invalid UTF-8 and output after the final event never crash the engine", async () => {
  const cut = await go(claude(), C("success"), { FAKE_MODE: "truncate" });
  assert.equal(cut.exitReason, "output_invalid");
  assert.equal(cut.invalidLines.truncated, 1);

  const huge = await go(claude(), C("success"), { FAKE_MODE: "hugeline" }, {});
  assert.equal(huge.exitReason, "finished", "a dropped oversized line does not stop later events");
  assert.equal(huge.invalidLines.oversized, 1);

  const utf = await go(claude(), C("success"), { FAKE_MODE: "badutf8" });
  assert.equal(utf.exitReason, "finished");
  assert.equal(utf.invalidLines.invalidUtf8, 1);

  const late = await go(claude(), C("success"), { FAKE_MODE: "trailing" });
  assert.equal(late.exitReason, "finished", "a later error result must not override the first final event");
  assert.equal(late.linesAfterFinal, 2);
  assert.equal(late.invalidLines.malformed, 1);
});

test("a stream over the size cap stops the process with output_invalid", async () => {
  const runner = createClaudeRunner({ exec: fakeExec(), maxStreamBytes: 100_000, maxLineBytes: 10_000, ...FAST });
  const s = scratch();
  try {
    const r = await runner.run(makeInput(s.dir, { FAKE_EVENTS: fixture(C("success")), FAKE_MODE: "hugeline" }));
    assert.equal(r.exitReason, "output_invalid");
    assert.match(r.detail ?? "", /exceeded/);
    assert.equal(r.killed, true);
  } finally {
    s.cleanup();
  }
});

// A stall of 300 ms, SIGTERM, and at most two graces of 1500 ms: a run that is still open after this is stuck, and fails with a message.
const STALL_DEADLINE_MS = 10_000;

test("no event within stall_timeout stops the run as stalled", async () => {
  // ESCALATION, not FAST: exitConfirmed needs the exit within one grace after SIGKILL, which a loaded machine can miss with 60 ms.
  const r = await go(createClaudeRunner({ exec: fakeExec(), ...ESCALATION }), C("success"), { FAKE_MODE: "silent" }, { stallTimeoutMs: 300 }, undefined, STALL_DEADLINE_MS);
  assert.equal(r.exitReason, "stalled");
  assert.equal(r.killed, true);
  assert.equal(r.exitConfirmed, true);
});

test("running past timeoutMs stops the run as timed_out even while events keep coming", async () => {
  const r = await go(claude(), CLAUDE_RETRIES, { FAKE_MODE: "retries" }, { timeoutMs: 400, stallTimeoutMs: 10_000 });
  assert.equal(r.exitReason, "timed_out");
});

// The stall timer starts at spawn, so it also counts the child's own start-up. With a short value a loaded machine
// stalls the run before the first retry event exists, and the result is "stalled" instead of the infra error.
const RETRY_STALL_MS = 2000;

test("API retries are not progress: a CLI retrying against a blocked network stalls as an infra error", async () => {
  const r = await go(claude(), CLAUDE_RETRIES, { FAKE_MODE: "retries" }, { stallTimeoutMs: RETRY_STALL_MS, timeoutMs: 20_000 });
  assert.equal(r.exitReason, "api_error");
  assert.ok(r.retryEvents >= 3, `saw ${r.retryEvents} retries`);
  assert.match(r.detail ?? "", /kept retrying/);
  const cx = await go(codex(), CODEX_RETRIES, { FAKE_AFTER: "hang" }, { stallTimeoutMs: RETRY_STALL_MS });
  assert.equal(cx.exitReason, "rate_limited", "the captured Codex retry says 429 Too Many Requests");
});

test("the engine abort stops the run as aborted and a process that ignores SIGTERM is killed", async () => {
  const ac = new AbortController();
  // Abort only once the child has installed its SIGTERM handler; a fixed delay can fire before it, and then
  // the default SIGTERM disposition ends the child and SIGKILL is never needed.
  const r = await go(createClaudeRunner({ exec: fakeExec(), ...ESCALATION }), NO_FINAL, { FAKE_AFTER: "ignoreterm" }, { signal: ac.signal }, () => ac.abort());
  assert.equal(r.exitReason, "aborted");
  assert.equal(r.killed, true);
  assert.equal(r.exitConfirmed, true);
  assert.equal(r.signal, "SIGKILL");
  const pre = new AbortController();
  pre.abort();
  const early = await go(claude(), NO_FINAL, { FAKE_AFTER: "hang" }, { signal: pre.signal });
  assert.equal(early.exitReason, "aborted");
});

test("a process that lingers after its final event is killed but the run still finished", async () => {
  const r = await go(createClaudeRunner({ exec: fakeExec(), ...ESCALATION }), C("success"), { FAKE_AFTER: "ignoreterm" });
  assert.equal(r.exitReason, "finished");
  assert.equal(r.killed, true);
  assert.equal(r.signal, "SIGKILL");
});

// The fake CLI exits only when the test writes the latch file, and the test writes it only after the supervisor has
// taken the final event (the tee resumes after the supervisor asked for the next chunk). So a supervisor that kills
// at the final event always kills before the exit, and one that leaves a CLI alone while it is within the grace does not.
test("a CLI that exits by itself within the grace after its final event is not signalled", async () => {
  const s = scratch();
  try {
    const latch = join(s.dir, "latch");
    const signals: string[] = [];
    const base = fakeExec();
    const exec: ExecFn = async (req) => {
      const h = await base(req);
      async function* tee(src: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
        let seen = "";
        for await (const chunk of src) {
          yield chunk;
          seen += Buffer.from(chunk).toString("utf8");
          if (seen.includes('"type":"result"')) writeFileSync(latch, "");
        }
      }
      return { ...h, stdout: tee(h.stdout), kill: (sig) => { signals.push(sig); h.kill(sig); } };
    };
    const env = { FAKE_EVENTS: fixture(C("success")), FAKE_AFTER: "latch", FAKE_LATCH: latch };
    const r = await createClaudeRunner({ exec, ...NATURAL_EXIT }).run(makeInput(s.dir, env));
    assert.equal(r.exitReason, "finished");
    assert.deepEqual(signals, []);
    assert.equal(r.killed, false);
    assert.equal(r.signal, null);
    assert.equal(r.exitCode, 0);
  } finally {
    s.cleanup();
  }
});

test("a process that exits without reading its huge prompt (EPIPE on stdin) is a result, not an uncaught error", async () => {
  const exec = (await import("./host-exec.ts")).createHostExec({ resolve: () => [process.execPath, "-e", "process.exit(0)"] });
  const s = scratch();
  try {
    const r = await createClaudeRunner({ exec, ...FAST }).run(makeInput(s.dir, {}, { brief: "x".repeat(8 * 1024 * 1024) }));
    assert.equal(r.exitReason, "cli_start_failed");
  } finally {
    s.cleanup();
  }
});

test("the key is masked raw and as base64, and echoed prompt text cannot flood any field of the result", async () => {
  // Built at run time: the secret scan of this repo must not find a literal that looks like a key.
  const key = ["sk", "ant", "api03", "SUPERSECRETVALUE1234567890abcd"].join("-");
  const env = { ANTHROPIC_API_KEY: key, FAKE_SECRET_VAR: "ANTHROPIC_API_KEY", FAKE_MODE: "echo-input", FAKE_STDERR: `boot ${key}` };
  const brief = "TICKET-TEXT ".repeat(16_000);
  const fragments = [0, 1, 2].map((lead) => Buffer.concat([Buffer.alloc(lead), Buffer.from(key)]).toString("base64").slice(4, 20));
  for (const runner of [claude(), codex()]) {
    const r = await go(runner, C("success"), env, { brief });
    const text = JSON.stringify(r);
    assert.ok(!text.includes(key), "raw key leaked");
    for (const f of fragments) assert.ok(!text.includes(f), `base64 of the key leaked (${f})`);
    assert.ok(text.includes("[redacted]"), "the masking left no trace, so the test saw nothing to mask");
    assert.ok(r.stderrTail.length <= 4096);
    assert.ok((r.rawHandoff?.length ?? 0) <= 16 * 1024);
    assert.ok((r.detail?.length ?? 0) <= 500);
    assert.ok(r.events.length <= 200 && r.events.every((e) => (e.text?.length ?? 0) <= 500));
    assert.ok(text.length < 100_000, `result is ${text.length} characters`);
  }
});
