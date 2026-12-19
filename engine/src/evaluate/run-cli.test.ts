import assert from "node:assert/strict";
import { test } from "node:test";
import { EvaluateFailure } from "./errors.ts";
import type { EvaluateCode } from "./errors.ts";
import { readVerdict, runEvaluatorCli } from "./run-cli.ts";
import type { CliRequest } from "./run-cli.ts";
import { SHA, TASK, acceptVerdict, fakeExec, fixtureLines, resultLine } from "./test-fixtures.ts";
import type { FakeRun } from "./test-fixtures.ts";

const req = (over: Partial<CliRequest> = {}): CliRequest => ({ argv: ["claude"], env: {}, stdin: "brief", cwd: "/work", timeoutMs: 5000, stallMs: 5000, ...over });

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
  assert.equal(readVerdict(out.verdictText, TASK, SHA).decision, "accept");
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
  assert.throws(() => readVerdict(text.verdictText, TASK, SHA), (e: unknown) => e instanceof EvaluateFailure && e.code === "verdict_invalid");
  assert.equal(await codeOf({ lines: [resultLine(undefined, { subtype: "error_max_structured_output_retries", is_error: true })] }), "verdict_missing");
});

test("no result event: a crash, a CLI that is not there, a start error", async () => {
  assert.equal(await codeOf({ lines: [JSON.stringify({ type: "assistant" })], exit: { code: 1 } }), "cli_crashed");
  assert.equal(await codeOf({ lines: [], exit: { code: null, signal: "SIGSEGV" } }), "cli_crashed");
  assert.equal(await codeOf({ lines: [], exit: { code: 127 } }), "cli_not_started");
  assert.equal(await codeOf({ lines: [], exit: { code: 126 } }), "cli_not_started");
  assert.equal(await codeOf({ lines: [], exit: { code: null, startError: "docker exec failed" } }), "cli_not_started");
});

test("a run that goes on too long is killed: timed_out; one that falls silent: stalled", async () => {
  const seen = { killed: [] as string[] };
  assert.equal(await codeOf({ hang: true, lines: [] }, { timeoutMs: 40, stallMs: 5000 }, seen), "timed_out");
  assert.deepEqual(seen.killed, ["SIGKILL"]);
  const seen2 = { killed: [] as string[] };
  assert.equal(await codeOf({ hang: true, lines: [] }, { timeoutMs: 5000, stallMs: 40 }, seen2), "stalled");
  assert.deepEqual(seen2.killed, ["SIGKILL"]);
});

test("a result that arrives and then a timeout does not matter, but a result after the stop is never used", async () => {
  assert.equal(await codeOf({ hang: true, lines: [resultLine(acceptVerdict())] }, { timeoutMs: 40, stallMs: 5000 }), "timed_out");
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
    assert.throws(() => readVerdict(typeof c === "string" ? c : JSON.stringify(c), TASK, SHA), (e: unknown) => e instanceof EvaluateFailure && e.code === "verdict_invalid" && e.class === "infra", JSON.stringify(c).slice(0, 60));
  }
  assert.throws(() => readVerdict(JSON.stringify(acceptVerdict()) + " ".repeat(129 * 1024), TASK, SHA), (e: unknown) => e instanceof EvaluateFailure && e.code === "verdict_invalid");
});
