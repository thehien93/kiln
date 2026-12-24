import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExitReason } from "../adapters/agent/index.ts";
import { CheckpointError } from "../checkpoint/index.ts";
import { actionFor, backoffMs as runBackoff } from "../run/classify.ts";
import { classifyError } from "../run/state.ts";
import { FAILURE_ACTIONS, FAILURE_CLASSES, backoffMs, classOfFailure, classOfRunAction, isFailureClass } from "./table.ts";

const REASONS: Record<ExitReason, true> = {
  finished: true, stalled: true, timed_out: true, budget_exceeded: true, rate_limited: true, api_error: true,
  cli_start_failed: true, config_error: true, context_exceeded: true, output_invalid: true, aborted: true,
};

test("the table is spec 4.4, row by row", () => {
  assert.deepEqual(FAILURE_ACTIONS, {
    infra: { action: "retry_backoff", counts: "infra" },
    env: { action: "oops_then_block", counts: "none" },
    verify: { action: "back_to_implement", counts: "attempts" },
    evaluate: { action: "back_to_implement", counts: "attempts" },
    spec: { action: "block_and_ask", counts: "none" },
    conflict: { action: "rebase", counts: "attempts" },
    policy: { action: "block", counts: "none" },
    security: { action: "block", counts: "none" },
  });
  assert.equal(FAILURE_CLASSES.length, 8);
  assert.ok(isFailureClass("env") && !isFailureClass("toString") && !isFailureClass(3));
});

test("every exit reason of the agent adapter lands on the counter that run/classify.ts decided", () => {
  for (const r of Object.keys(REASONS) as ExitReason[]) {
    const a = actionFor(r);
    const cls = classOfRunAction(a);
    if (a === "finished") { assert.equal(cls, undefined, r); continue; }
    const want = a === "infra" ? "infra" : a === "attempt" ? "attempts" : "none";
    assert.equal(FAILURE_ACTIONS[cls!].counts, want, r);
  }
  assert.throws(() => classOfRunAction("invented" as never), /unhandled run action/);
});

test("classOfFailure follows classifyError: policy, config as env, infra, and a bug is not a task failure", () => {
  assert.equal(classOfFailure(classifyError(new CheckpointError("BAD_STEP_ID", "x"))), "policy");
  assert.equal(classOfFailure(classifyError(new Error("docker went away"))), "infra");
  assert.equal(classOfFailure(classifyError(new TypeError("mine"))), undefined);
  assert.equal(classOfFailure({ kind: "config", message: "m" }), "env");
  assert.throws(() => classOfFailure({ kind: "other" as never, message: "m" }), /unhandled failure kind/);
});

test("backoff is the one of run/classify.ts: both ends of its range", () => {
  assert.equal(backoffMs, runBackoff);
  assert.equal(backoffMs(1), 10_000);
  assert.equal(backoffMs(2), 20_000);
  assert.equal(backoffMs(6), 300_000);
  assert.equal(backoffMs(7), 300_000);
  assert.equal(backoffMs(1_000_000), 300_000);
  assert.equal(backoffMs(0), 0);
});
