import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInput } from "./input.ts";
import type { RawRows } from "./input.ts";
import type { RawEvent } from "./events.ts";
import { computeMetrics } from "./metrics.ts";
import type { Metric, MetricName } from "./metrics.ts";
import { dayWindow } from "./window.ts";

let seq = 0;
const ev = (taskId: string, type: string, at: string, payload: unknown): RawEvent => ({ seq: ++seq, taskId, runId: null, type, at, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });
const task = (id: string, created: string) => ({ id, project: "p", status: "QUEUED", created_at: created });
const merged = (id: string, at: string, by: "engine" | "human" = "engine") => ev(id, "task.merged", at, { mergeSha: "s", prHeadSha: "h", builtOn: [], by });
const cost = (id: string, at: string, usd: number) => ev(id, "run.cost", at, { usd });
const verified = (id: string, at: string, passed: boolean) => ev(id, "run.verified", at, { sha: "x", passed, stage: "test", reason: "", result: null });

/**
 * Hand-computed data set, window 2026-12-06 UTC. Events are appended in time order per the seq counter.
 *  A created 12-05 10:00, merged 12-06 01:00 by engine, costs 0.50 (12-05) + 0.25 (12-06), first verify pass 12-06 00:30
 *  B created 12-06 02:00, merged 12-06 05:00 by engine after one human.intervention, cost 1.25, verify fail 03:30 then pass 04:30, reverted 12-06 09:00
 *  C created 12-06 03:00, merged 12-06 04:00 by a human, cost 2.00, first verify pass 03:45
 *  D created 12-06 06:00, transition to NEEDS_CLARIFICATION
 *  E created 12-04, merged 12-05 23:00 by engine (outside the UTC day, inside the Ho Chi Minh day), first verify fail 12-05 22:00
 *  E is also reverted 12-06 10:00, but its merge is outside the window, so it is not in the revert cohort
 *  F created 12-06 07:00, task.blocked reason "spec";  G created 12-06 08:00, task.blocked reason "budget"
 */
function sample(): RawRows {
  seq = 0;
  const events: RawEvent[] = [
    verified("E", "2026-12-05T22:00:00Z", false),
    merged("E", "2026-12-05T23:00:00Z"),
    cost("A", "2026-12-05T12:00:00Z", 0.5),
    verified("A", "2026-12-06T00:30:00Z", true),
    cost("A", "2026-12-06T00:15:00Z", 0.25),
    merged("A", "2026-12-06T01:00:00Z"),
    ev("B", "human.intervention", "2026-12-06T03:00:00Z", { kind: "comment", by: "alice" }),
    verified("B", "2026-12-06T03:30:00Z", false),
    verified("C", "2026-12-06T03:45:00Z", true),
    merged("C", "2026-12-06T04:00:00Z", "human"),
    verified("B", "2026-12-06T04:30:00Z", true),
    cost("B", "2026-12-06T04:40:00Z", 1.25),
    merged("B", "2026-12-06T05:00:00Z"),
    cost("C", "2026-12-06T03:50:00Z", 2),
    ev("D", "task.transition", "2026-12-06T06:30:00Z", { from: "INTAKE", to: "NEEDS_CLARIFICATION", event: "readiness-fail", attempts: 0, infra: 0 }),
    ev("F", "task.blocked", "2026-12-06T07:30:00Z", { reason: "spec", detail: "no acceptance criteria" }),
    ev("G", "task.blocked", "2026-12-06T08:30:00Z", { reason: "budget", detail: "" }),
    ev("B", "task.reverted", "2026-12-06T09:00:00Z", { sha: "abc" }),
    ev("E", "task.reverted", "2026-12-06T10:00:00Z", { sha: "def" }),
  ];
  return {
    tasks: [task("A", "2026-12-05T10:00:00Z"), task("B", "2026-12-06T02:00:00Z"), task("C", "2026-12-06T03:00:00Z"), task("D", "2026-12-06T06:00:00Z"),
      task("E", "2026-12-04T10:00:00Z"), task("F", "2026-12-06T07:00:00Z"), task("G", "2026-12-06T08:00:00Z")],
    runs: [], events,
  };
}

function get(ms: Metric[], name: MetricName): Metric {
  const m = ms.find((x) => x.name === name);
  assert.ok(m, name);
  return m;
}
function value(ms: Metric[], name: MetricName): { value: number; numerator: number; denominator: number } {
  const m = get(ms, name);
  assert.equal(m.status, "value", `${name}: ${m.note}`);
  if (m.status !== "value") throw new Error("unreachable");
  return { value: m.value, numerator: m.numerator, denominator: m.denominator };
}

test("every metric of spec section 9 on a hand-computed day (UTC)", () => {
  const input = buildInput(sample());
  assert.deepEqual(input.malformed, []);
  const ms = computeMetrics(input, dayWindow("2026-12-06", "UTC"));
  assert.equal(ms.length, 8);
  // merged in the window: A, B, C (E merged 23:00 the day before)
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 1 / 3, numerator: 1, denominator: 3 });
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 1 / 3, numerator: 1, denominator: 3 });
  // first verify in the window: A pass, B fail, C pass (E's first verify was yesterday); B's later pass does not count
  assert.deepEqual(value(ms, "first_pass_verify_rate"), { value: 2 / 3, numerator: 2, denominator: 3 });
  assert.deepEqual(value(ms, "revert_rate"), { value: 1 / 3, numerator: 1, denominator: 3 });
  // (0.50 + 0.25) + 1.25 + 2.00 = 4.00 over 3 tasks, including A's cost from the day before
  assert.deepEqual(value(ms, "cost_per_merged_task"), { value: 4 / 3, numerator: 4, denominator: 3 });
  // A 15 h, B 3 h, C 1 h: 19 h / 3
  assert.deepEqual(value(ms, "time_per_merged_task"), { value: (19 * 3_600_000) / 3, numerator: 19 * 3_600_000, denominator: 3 });
  // created in the window: B, C, D, F, G; spec: D (needs clarification) and F
  assert.deepEqual(value(ms, "blocked_by_spec_rate"), { value: 2 / 5, numerator: 2, denominator: 5 });
  const catchRate = get(ms, "evaluator_catch_rate");
  assert.equal(catchRate.status, "no_source");
});

test("the same events in another time zone give another day: Ho Chi Minh includes E's merge", () => {
  const ms = computeMetrics(buildInput(sample()), dayWindow("2026-12-06", "Asia/Ho_Chi_Minh"));
  // window 12-05 17:00Z .. 12-06 17:00Z: merged E, A, B, C; autonomous E and A
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 2 / 4, numerator: 2, denominator: 4 });
  // first verify in the window now includes E (fail): E fail, A pass, B fail, C pass
  assert.deepEqual(value(ms, "first_pass_verify_rate"), { value: 2 / 4, numerator: 2, denominator: 4 });
});

test("an empty window gives no data, never 0 or 100 percent", () => {
  const ms = computeMetrics(buildInput(sample()), dayWindow("2026-01-01", "UTC"));
  for (const m of ms) assert.notEqual(m.status, "value", m.name);
  assert.deepEqual(ms.map((m) => m.status), ["no_data", "no_data", "no_data", "no_source", "no_data", "no_data", "no_data", "no_data"]);
  const empty = computeMetrics(buildInput({ tasks: [], runs: [], events: [] }), dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(empty.map((m) => m.status), ["no_data", "no_data", "no_data", "no_source", "no_data", "no_data", "no_data", "no_data"]);
});

test("a real zero stays a value: merged tasks that all needed a person give 0 percent", () => {
  seq = 0;
  const raw: RawRows = { tasks: [task("H", "2026-12-06T01:00:00Z")], runs: [], events: [merged("H", "2026-12-06T02:00:00Z", "human")] };
  const ms = computeMetrics(buildInput(raw), dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0, numerator: 0, denominator: 1 });
  assert.deepEqual(value(ms, "revert_rate"), { value: 0, numerator: 0, denominator: 1 });
});

test("an intervention after the merge does not make the merge non-autonomous", () => {
  seq = 0;
  const raw: RawRows = { tasks: [task("H", "2026-12-06T01:00:00Z")], runs: [], events: [merged("H", "2026-12-06T02:00:00Z"), ev("H", "human.intervention", "2026-12-06T03:00:00Z", { kind: "comment", by: "bob" })] };
  const ms = computeMetrics(buildInput(raw), dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 1, numerator: 1, denominator: 1 });
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 0, numerator: 0, denominator: 1 });
});

test("malformed events are counted with their reason and never used in a metric", () => {
  seq = 0;
  const bad: RawEvent[] = [
    ev("A", "run.cost", "2026-12-06T01:00:00Z", { usd: -1 }),
    ev("A", "run.cost", "2026-12-06T01:00:00Z", { usd: "3" }),
    ev("A", "run.cost", "2026-12-06T01:00:00Z", { usd: null }),
    ev("A", "run.cost", "2026-12-06T01:00:00Z", "{not json"),
    ev("A", "run.cost", "2026-12-06T01:00:00Z", []),
    ev("A", "run.verified", "2026-12-06T01:00:00Z", { passed: "yes" }),
    ev("A", "task.merged", "2026-12-06T01:00:00Z", { by: "robot" }),
    ev("A", "task.merged", "yesterday", { by: "engine" }),
    ev("A", "task.transition", "2026-12-06T01:00:00Z", { from: "X", to: "NOT_A_STATE", event: "e" }),
    ev("A", "human.intervention", "2026-12-06T01:00:00Z", { kind: 3 }),
    { seq: ++seq, taskId: "A", runId: null, type: "task.blocked", at: "2026-12-06T01:00:00Z", payload: null },
    ev("A", "something.else", "2026-12-06T01:00:00Z", "not even json"),
  ];
  const input = buildInput({ tasks: [task("A", "garbage")], runs: [], events: [...bad, merged("A", "2026-12-06T02:00:00Z"), cost("A", "2026-12-06T02:00:00Z", 0.5)] });
  assert.equal(input.malformed.length, 11 + 1);
  assert.deepEqual(input.malformed.filter((m) => m.kind === "event").map((m) => m.type), [
    "run.cost", "run.cost", "run.cost", "run.cost", "run.cost", "run.verified", "task.merged", "task.merged", "task.transition", "human.intervention", "task.blocked",
  ]);
  assert.deepEqual(input.malformed.filter((m) => m.kind === "task").map((m) => m.id), ["A"]);
  const ms = computeMetrics(input, dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(value(ms, "cost_per_merged_task"), { value: 0.5, numerator: 0.5, denominator: 1 });
  assert.equal(get(ms, "time_per_merged_task").status, "no_data");
});
