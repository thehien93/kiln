import assert from "node:assert/strict";
import { test } from "node:test";
import { EvaluateFailure } from "./errors.ts";
import type { EvaluateCode } from "./errors.ts";
import { makeRedactor } from "../git/env.ts";
import { readVerdict, runEvaluatorCli } from "./run-cli.ts";
import type { CliRequest } from "./run-cli.ts";
import { SHA, TASK, acceptVerdict, fakeExec, fixtureLines, resultLine } from "./test-fixtures.ts";
import type { FakeRun } from "./test-fixtures.ts";

const req = (over: Partial<CliRequest> = {}): CliRequest => ({ argv: ["claude"], env: {}, stdin: "brief", cwd: "/work", timeoutMs: 5000, stallMs: 5000, redact: (x) => x, ...over });

async function codeOf(run: FakeRun, over: Partial<CliRequest> = {}, seen = { killed: [] as string[] }): Promise<EvaluateCode | "ok"> {
  try {
    await runEvaluatorCli(fakeExec(run, seen), req(over));
    return "ok";
  } catch (e) {
    assert.ok(e instanceof EvaluateFailure, String(e));
    return e.code;
  }
}

test("a result event with a structured output gives its text and cost, and nothing but stdout is read", async () => {
  const out = await runEvaluatorCli(fakeExec({ lines: ["not json", JSON.stringify({ type: "assistant" }), resultLine(acceptVerdict())] }), req());
  assert.equal(readVerdict(out.verdictText, TASK, SHA, (x) => x).decision, "accept");
  assert.equal(out.costUsd, 0.01);
});

test("the last line without a newline still counts", async () => {
  const out = await runEvaluatorCli(fakeExec({ chunks: [resultLine(acceptVerdict())] }), req());
  assert.ok(out.verdictText.includes("demo#1"));
});

test("captured error results map to their class: 401, 404, 429, 529, budget, context, 400", async () => {
  const table: Array<[string, EvaluateCode]> = [
    ["claude-2.1.336-401.jsonl", "auth_failed"], ["claude-2.1.336-404.jsonl", "model_config"], ["claude-2.1.336-429.jsonl", "rate_limited"],
    ["claude-2.1.336-529.jsonl", "api_error"], ["claude-2.1.336-budget.jsonl", "budget_exceeded"], ["claude-2.1.336-ctx.jsonl", "context_exceeded"],
    ["claude-2.1.336-err400.jsonl", "api_error"],
  ];
  for (const [file, code] of table) assert.equal(await codeOf({ lines: fixtureLines(file), exit: { code: 1 } }), code, file);
});

test("a final event with no structured output, or a bad one, is verdict_missing (infra)", async () => {
  assert.equal(await codeOf({ lines: [resultLine(undefined)] }), "verdict_missing");
  // Plain text instead of a structured output is still only text: the loader refuses it, it is never read as "accept".
  const text = await runEvaluatorCli(fakeExec({ lines: [resultLine(null, { result: "I accept." })] }), req());
  assert.throws(() => readVerdict(text.verdictText, TASK, SHA, (x) => x), (e: unknown) => e instanceof EvaluateFailure && e.code === "verdict_invalid");
  assert.equal(await codeOf({ lines: [resultLine(undefined, { subtype: "error_max_structured_output_retries", is_error: true })] }), "verdict_missing");
});

test("no result event: a crash, a CLI that is not there, a start error", async () => {
  assert.equal(await codeOf({ lines: [JSON.stringify({ type: "assistant" })], exit: { code: 1 } }), "cli_crashed");
  assert.equal(await codeOf({ lines: [], exit: { code: null, signal: "SIGSEGV" } }), "cli_crashed");
  assert.equal(await codeOf({ lines: [], exit: { code: 127 } }), "cli_not_started");
  assert.equal(await codeOf({ lines: [], exit: { code: 126 } }), "cli_not_started");
  assert.equal(await codeOf({ lines: [], exit: { code: null, startError: "docker exec failed" } }), "cli_not_started");
});

// No real timer ends these runs: the clock is a stand-in that only moves when the test fires one named timer, so the outcome
// is certain on any machine, loaded or not. The two limits get different values so that the timer that fired is known.
type Fake = { timers: Array<{ fn: () => void; ms: number; live: boolean }>; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };
function fakeClock(): Fake {
  const timers: Fake["timers"] = [];
  return {
    timers,
    setTimeout(fn, ms) { const t = { fn, ms, live: true }; timers.push(t); return t; },
    clearTimeout(h) { (h as { live: boolean }).live = false; },
  };
}
/** Fires the live timer with this limit once at least `registered` timers exist (the run has started, or has re-armed after a line). */
async function fire(clock: Fake, ms: number, registered: number): Promise<void> {
  while (clock.timers.length < registered) await new Promise((r) => setImmediate(r));
  const t = clock.timers.find((x) => x.live && x.ms === ms);
  assert.ok(t, `a live timer of ${ms} ms`);
  t.live = false;
  t.fn();
}
const TIMEOUT = 111_111;
const STALL = 222_222;

test("a run that goes on too long is killed: timed_out; one that falls silent: stalled", async () => {
  const seen = { killed: [] as string[] };
  const c1 = fakeClock();
  const p1 = codeOf({ hang: true, lines: [] }, { timeoutMs: TIMEOUT, stallMs: STALL, clock: c1 }, seen);
  await fire(c1, TIMEOUT, 2);
  assert.equal(await p1, "timed_out");
  assert.deepEqual(seen.killed, ["SIGKILL"]);
  const seen2 = { killed: [] as string[] };
  const c2 = fakeClock();
  const p2 = codeOf({ hang: true, lines: [] }, { timeoutMs: TIMEOUT, stallMs: STALL, clock: c2 }, seen2);
  await fire(c2, STALL, 2);
  assert.equal(await p2, "stalled");
  assert.deepEqual(seen2.killed, ["SIGKILL"]);
});

test("a timeout wins over a verdict that was already printed: the run is infra, never a decision", async () => {
  const c = fakeClock();
  const p = codeOf({ hang: true, lines: [resultLine(acceptVerdict())] }, { timeoutMs: TIMEOUT, stallMs: STALL, clock: c });
  await fire(c, TIMEOUT, 3); // 3: the two timers of the start and the stall timer re-armed after the printed line
  assert.equal(await p, "timed_out");
});

test("output over the limit is cut and counted: output_too_large, even when the verdict was in it", async () => {
  const seen = { killed: [] as string[] };
  assert.equal(await codeOf({ hang: true, chunks: ["x".repeat(2000) + "\n", resultLine(acceptVerdict()) + "\n"] }, { maxStdoutBytes: 1500 }, seen), "output_too_large");
  assert.deepEqual(seen.killed, ["SIGKILL"]);
  // An oversized single line is dropped, never buffered whole; no verdict is read from it.
  assert.equal(await codeOf({ chunks: [`${resultLine("y".repeat(600 * 1024))}\n`] }), "cli_crashed");
});

test("the verdict loader refuses anything wrong, and the answer is verdict_invalid, never a decision", () => {
  const cases: unknown[] = [
    "not json", "[]", {}, { ...acceptVerdict(), decision: "approve" }, { ...acceptVerdict(), head_sha: "c".repeat(40) },
    { ...acceptVerdict(), task_id: "other#1" }, { ...acceptVerdict(), score: 9 }, { ...acceptVerdict(), acceptance_criteria: [] },
    { ...acceptVerdict(), decision: "reject" },
  ];
  for (const c of cases) {
    assert.throws(() => readVerdict(typeof c === "string" ? c : JSON.stringify(c), TASK, SHA, (x) => x), (e: unknown) => e instanceof EvaluateFailure && e.code === "verdict_invalid" && e.class === "infra", JSON.stringify(c).slice(0, 60));
  }
  assert.throws(() => readVerdict(JSON.stringify(acceptVerdict()) + " ".repeat(129 * 1024), TASK, SHA, (x) => x), (e: unknown) => e instanceof EvaluateFailure && e.code === "verdict_invalid");
});

// L110: the CLI's own error text is cut to one line of 200 characters, with the key anywhere in it.
// Built from parts so that the repo's own secret scan does not see a key in this file.
const KEY = ["sk", "ant", "api03", "Zq7Rt2Lm9Xc4Vb8Nw5Ky1Hd6Jf3Gs0PaUeOiTyQwErAbCdEfGhIjKl"].join("-");
const errorEvent = (message: string): string => JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: message });

test("the model key never reaches an error message: whole, with its end cut off by the line limit, or split over lines", async () => {
  const redact = makeRedactor({ ANTHROPIC_API_KEY: KEY });
  const messages = [
    `Invalid API key ${KEY} for this request`,
    `${"x".repeat(180)} ${KEY}`,
    `${"x".repeat(190)}${KEY}`,
    `${KEY.slice(0, 30)}\n${KEY.slice(30)}`,
    `${"y".repeat(5)} ${KEY.slice(12)}`,
  ];
  for (const m of messages) {
    let failure: EvaluateFailure | undefined;
    try {
      await runEvaluatorCli(fakeExec({ lines: [errorEvent(m)] }), req({ redact }));
    } catch (e) {
      failure = e as EvaluateFailure;
    }
    assert.ok(failure instanceof EvaluateFailure, m.slice(0, 40));
    for (let i = 0; i + 8 <= KEY.length; i++) assert.ok(!failure.message.includes(KEY.slice(i, i + 16)) || KEY.slice(i, i + 16).length < 16, `a part of the key at ${i} is in: ${failure.message.slice(0, 80)}`);
  }
  let control = "";
  try { await runEvaluatorCli(fakeExec({ lines: [errorEvent(`Invalid API key ${KEY}`)] }), req()); } catch (e) { control = (e as Error).message; }
  assert.ok(control.includes(KEY.slice(0, 20)), "control: without the redactor the key is in the message, so the test can fail");
});

test("L116: a valid verdict that carries the key in its evidence is masked before it is parsed and kept: whole, cut and split", async () => {
  const redact = makeRedactor({ ANTHROPIC_API_KEY: KEY });
  for (const piece of [KEY, KEY.slice(0, -10), KEY.slice(10), `${KEY.slice(0, 30)}\n${KEY.slice(30)}`]) {
    const v = acceptVerdict();
    v.acceptance_criteria[0]!.evidence = `The page printed ${piece} and then showed the name intact in the list.`;
    const out = await runEvaluatorCli(fakeExec({ lines: [resultLine(v)] }), req({ redact }));
    for (let i = 0; i + 16 <= KEY.length; i++) assert.ok(!out.verdictText.includes(KEY.slice(i, i + 16)), `part at ${i} survived`);
    assert.equal(readVerdict(out.verdictText, TASK, SHA, redact).decision, "accept", "the verdict is still a verdict");
  }
  const control = await runEvaluatorCli(fakeExec({ lines: [resultLine({ ...acceptVerdict(), acceptance_criteria: [{ ac_index: 1, status: "pass", evidence: `printed ${KEY} fine here ok` }, acceptVerdict().acceptance_criteria[1]!] })] }), req());
  assert.ok(control.verdictText.includes(KEY), "control: without the redactor the key stays, so the test can fail");
});

test("a failed paid run carries the cost its result event reported; a stall or a timeout, which report none, carry none", async () => {
  const costOf = async (run: FakeRun, over: Partial<CliRequest> = {}): Promise<number | undefined> => {
    try { await runEvaluatorCli(fakeExec(run), req(over)); } catch (e) { assert.ok(e instanceof EvaluateFailure, String(e)); return e.costUsd; }
    return assert.fail("expected a failure");
  };
  assert.equal(await costOf({ lines: [resultLine(undefined, { subtype: "error_max_structured_output_retries", is_error: true, total_cost_usd: 0.37 })] }), 0.37, "no structured output");
  assert.equal(await costOf({ lines: [resultLine(undefined, { is_error: true, api_error_status: 429, result: "slow down", total_cost_usd: 0.12 })] }), 0.12, "an error result");
  assert.equal(await costOf({ lines: [resultLine(undefined, { total_cost_usd: 0.21 })] }), 0.21, "a successful run that gave no structured output");
  assert.equal(await costOf({ lines: [], hang: true }, { stallMs: 20, timeoutMs: 5000 }), undefined, "a stall reports no cost");
});
