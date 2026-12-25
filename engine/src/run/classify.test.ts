import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExitReason } from "../adapters/agent/index.ts";
import { DbError, SlotCreateError } from "../workspace/errors.ts";
import { actionFor, backoffMs } from "./classify.ts";
import { classifyError } from "./state.ts";

const TABLE: Record<ExitReason, string> = {
  finished: "finished",
  stalled: "infra",
  timed_out: "infra",
  rate_limited: "infra",
  api_error: "infra",
  aborted: "infra",
  context_exceeded: "attempt",
  output_invalid: "attempt",
  config_error: "env",
  cli_start_failed: "env",
  budget_exceeded: "policy",
};

test("every exit reason maps to the action the owner decided on PR #60", () => {
  for (const [reason, action] of Object.entries(TABLE)) assert.equal(actionFor(reason as ExitReason), action, reason);
});

test("an unknown exit reason is an error, not a silent default", () => {
  assert.throws(() => actionFor("invented" as ExitReason), /unhandled exit reason/);
});

test("backoff is min(10s x 2^(n-1), 5m)", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 100].map(backoffMs), [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  assert.equal(backoffMs(0), 0);
});

test("a database service that does not start, or a slot that fails to make it, is infrastructure: never a verdict on the agent, and it is retried and counted", () => {
  assert.equal(classifyError(new DbError("database kiln.p.s.db did not become ready within 60 s")).kind, "infra");
  assert.equal(classifyError(new SlotCreateError("creating slot p.s failed: the database did not start", false)).kind, "infra");
});
