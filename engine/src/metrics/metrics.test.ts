import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInput } from "./input.ts";
import type { RawRows } from "./input.ts";
import type { RawEvent } from "./events.ts";
import { computeMetrics } from "./metrics.ts";
import type { Metric, MetricName } from "./metrics.ts";
import { dayWindow } from "./window.ts";

let seq = 0;
const ev = (taskId: string, type: string, at: string, payload: unknown, runId: number | null = null): RawEvent => ({ seq: ++seq, taskId, runId, type, at, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });
const task = (id: string, created: string) => ({ id, project: "p", status: "QUEUED", created_at: created });
const merged = (id: string, at: string, by: "engine" | "human" = "engine") => ev(id, "task.merged", at, { mergeSha: "s", prHeadSha: "h", builtOn: [], by });
const cost = (id: string, at: string, usd: number, runId: number | null = null) => ev(id, "run.cost", at, { usd }, runId);
const run = (id: number, taskId: string) => ({ id, taskId, role: "implementer", reservedAt: "2026-12-05T00:00:00Z", endedAt: null, outcome: null });
const verified = (id: string, at: string, passed: boolean) => ev(id, "run.verified", at, { sha: "x", passed, stage: "test", reason: "", result: null });

/**
 * Hand-computed data set, window 2026-12-06 UTC. Events are appended in time order per the seq counter.
 *  A created 12-05 10:00, merged 12-06 01:00 by engine, costs 0.50 (12-05) + 0.25 (12-06), first verify pass 12-06 00:30
 *  B created 12-06 02:00, merged 12-06 05:00 by engine after one human.intervention, cost 1.25, verify fail 03:30 then pass 04:30, reverted 12-06 09:00
 *  C created 12-06 03:00, merged 12-06 04:00 by a human, cost 2.00, first verify pass 03:45
 *  D created 12-06 06:00, transition to NEEDS_CLARIFICATION
 *  E created 12-04, merged 12-05 23:00 by engine (outside the UTC day, inside the Ho Chi Minh day), first verify fail 12-05 22:00
 *  E is also reverted 12-06 10:00, but its merge is outside the window, so it is not in the revert cohort
 *  D also has a cost of 3.00 on run 6 but is never merged: that cost is not counted. C has a second run (5) with no run.cost event.
 *  F created 12-06 07:00, task.blocked with failure_class spec
 *  G created 12-06 08:00, task.blocked with reason text "spec" but failure_class policy (a look-alike: not a spec block)
 *  J created 12-06 09:45, a transition from BLOCKED to BLOCKED (failure_class spec): not a new block
 *  H created 12-06 09:00, transition to BLOCKED with failure_class spec; I created 12-06 09:30, transition to BLOCKED reason "spec", failure_class infra
 */
function sample(): RawRows {
  seq = 0;
  const events: RawEvent[] = [
    verified("E", "2026-12-05T22:00:00Z", false),
    merged("E", "2026-12-05T23:00:00Z"),
    cost("A", "2026-12-05T12:00:00Z", 0.5, 1),
    verified("A", "2026-12-06T00:30:00Z", true),
    cost("A", "2026-12-06T00:15:00Z", 0.25, 2),
    merged("A", "2026-12-06T01:00:00Z"),
    ev("B", "human.intervention", "2026-12-06T03:00:00Z", { kind: "comment", by: "alice" }),
    verified("B", "2026-12-06T03:30:00Z", false),
    verified("C", "2026-12-06T03:45:00Z", true),
    merged("C", "2026-12-06T04:00:00Z", "human"),
    verified("B", "2026-12-06T04:30:00Z", true),
    cost("B", "2026-12-06T04:40:00Z", 1.25, 3),
    merged("B", "2026-12-06T05:00:00Z"),
    cost("C", "2026-12-06T03:50:00Z", 2, 4),
    cost("D", "2026-12-06T06:10:00Z", 3, 6),
    ev("D", "task.transition", "2026-12-06T06:30:00Z", { from: "INTAKE", to: "NEEDS_CLARIFICATION", event: "readiness-fail", attempts: 0, infra: 0 }),
    ev("F", "task.blocked", "2026-12-06T07:30:00Z", { reason: "criteria missing", detail: "no acceptance criteria", failure_class: "spec" }),
    ev("G", "task.blocked", "2026-12-06T08:30:00Z", { reason: "spec", detail: "", failure_class: "policy" }),
    ev("H", "task.transition", "2026-12-06T09:10:00Z", { from: "RUNNING", to: "BLOCKED", event: "blocked", attempts: 0, infra: 0, reason: "unclear", failure_class: "spec" }),
    ev("I", "task.transition", "2026-12-06T09:40:00Z", { from: "RUNNING", to: "BLOCKED", event: "blocked", attempts: 0, infra: 0, reason: "spec", failure_class: "infra" }),
    ev("J", "task.transition", "2026-12-06T09:50:00Z", { from: "BLOCKED", to: "BLOCKED", event: "head-diverged", attempts: 0, infra: 0, reason: "head moved", failure_class: "spec" }),
    ev("A", "eval.verdict", "2026-12-06T00:20:00Z", { decision: "reject", headSha: "h1", findings: 2 }),
    ev("B", "eval.verdict", "2026-12-06T03:40:00Z", { decision: "reject", headSha: "h2", findings: 1 }),
    ev("C", "eval.verdict", "2026-12-06T03:55:00Z", { decision: "accept", headSha: "h3", findings: 0 }),
    ev("B", "task.reverted", "2026-12-06T09:00:00Z", { sha: "abc" }),
    ev("E", "task.reverted", "2026-12-06T10:00:00Z", { sha: "def" }),
  ];
  return {
    tasks: [task("A", "2026-12-05T10:00:00Z"), task("B", "2026-12-06T02:00:00Z"), task("C", "2026-12-06T03:00:00Z"), task("D", "2026-12-06T06:00:00Z"),
      task("E", "2026-12-04T10:00:00Z"), task("F", "2026-12-06T07:00:00Z"), task("G", "2026-12-06T08:00:00Z"), task("H", "2026-12-06T09:00:00Z"), task("I", "2026-12-06T09:30:00Z"), task("J", "2026-12-06T09:45:00Z")],
    runs: [run(1, "A"), run(2, "A"), run(3, "B"), run(4, "C"), run(5, "C"), run(6, "D")], events, truncated: [],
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
  assert.deepEqual(input.incomplete, []);
  const ms = computeMetrics(input, dayWindow("2026-12-06", "UTC"));
  assert.equal(ms.length, 8);
  // merged in the window: A, B, C (E merged 23:00 the day before)
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 1 / 3, numerator: 1, denominator: 3 });
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 1 / 3, numerator: 1, denominator: 3 });
  // first verify in the window: A pass, B fail, C pass (E's first verify was yesterday); B's later pass does not count
  assert.deepEqual(value(ms, "first_pass_verify_rate"), { value: 2 / 3, numerator: 2, denominator: 3 });
  assert.deepEqual(value(ms, "revert_rate"), { value: 1 / 3, numerator: 1, denominator: 3 });
  // (0.50 + 0.25) + 1.25 + 2.00 = 4.00 over 3 tasks, including A's cost from the day before; D's 3.00 is not merged, so not counted
  assert.deepEqual(value(ms, "cost_per_merged_task"), { value: 4 / 3, numerator: 4, denominator: 3 });
  const cost = get(ms, "cost_per_merged_task");
  // runs 1..5 belong to the merged tasks; run 5 has no run.cost event: the figure is a lower bound
  assert.deepEqual(cost.status === "value" ? cost.lowerBound : undefined, { unpricedRuns: 1, runs: 5 });
  // A 15 h, B 3 h, C 1 h: 19 h / 3
  assert.deepEqual(value(ms, "time_per_merged_task"), { value: (19 * 3_600_000) / 3, numerator: 19 * 3_600_000, denominator: 3 });
  // created in the window: B, C, D, F, G, H, I, J; spec: D (needs clarification), F and H by failure_class; G and I only say "spec" in free text; J is BLOCKED to BLOCKED
  assert.deepEqual(value(ms, "blocked_by_spec_rate"), { value: 3 / 8, numerator: 3, denominator: 8 });
  // 3 verdicts in the window, no person's label yet: no data, with the number of rejects in the note
  const catchRate = get(ms, "evaluator_catch_rate");
  assert.equal(catchRate.status, "no_data");
  assert.match(catchRate.note, /2 evaluator rejects in the window, none confirmed/);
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
  assert.deepEqual(ms.map((m) => m.status), ["no_data", "no_data", "no_data", "no_data", "no_data", "no_data", "no_data", "no_data"]);
  const empty = computeMetrics(buildInput({ tasks: [], runs: [], events: [], truncated: [] }), dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(empty.map((m) => m.status), ["no_data", "no_data", "no_data", "no_data", "no_data", "no_data", "no_data", "no_data"]);
});

test("a real zero stays a value: once the engine has merged (on another day), merged tasks that all needed a person give 0 percent", () => {
  seq = 0;
  const raw: RawRows = { tasks: [task("E", "2026-12-05T01:00:00Z"), task("H", "2026-12-06T01:00:00Z")], runs: [], truncated: [], events: [merged("E", "2026-12-05T02:00:00Z"), merged("H", "2026-12-06T02:00:00Z", "human")] };
  const ms = computeMetrics(buildInput(raw), dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0, numerator: 0, denominator: 1 });
  assert.deepEqual(value(ms, "revert_rate"), { value: 0, numerator: 0, denominator: 1 });
});

test("an intervention after the merge does not make the merge non-autonomous", () => {
  seq = 0;
  const raw: RawRows = { tasks: [task("H", "2026-12-06T01:00:00Z")], runs: [], truncated: [], events: [merged("H", "2026-12-06T02:00:00Z"), ev("H", "human.intervention", "2026-12-06T03:00:00Z", { kind: "comment", by: "bob" })] };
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
  const input = buildInput({ tasks: [task("A", "garbage")], runs: [], truncated: [], events: [...bad, merged("A", "2026-12-06T02:00:00Z"), cost("A", "2026-12-06T02:00:00Z", 0.5)] });
  assert.equal(input.malformed.length, 11 + 1);
  assert.deepEqual(input.malformed.filter((m) => m.kind === "event").map((m) => m.type), [
    "run.cost", "run.cost", "run.cost", "run.cost", "run.cost", "run.verified", "task.merged", "task.merged", "task.transition", "human.intervention", "task.blocked",
  ]);
  assert.deepEqual(input.malformed.filter((m) => m.kind === "task").map((m) => m.id), ["A"]);
  const ms = computeMetrics(input, dayWindow("2026-12-06", "UTC"));
  assert.deepEqual(value(ms, "cost_per_merged_task"), { value: 0.5, numerator: 0.5, denominator: 1 });
  assert.equal(get(ms, "time_per_merged_task").status, "no_data");
});

test("evaluator catch rate: judged rejects only, in the window, matched by task and head sha", () => {
  seq = 0;
  const raw: RawRows = {
    tasks: [], runs: [], truncated: [],
    events: [
      ev("A", "eval.verdict", "2026-12-06T01:00:00Z", { decision: "reject", headSha: "h1", findings: 2 }),
      ev("B", "eval.verdict", "2026-12-06T02:00:00Z", { decision: "reject", headSha: "h2", findings: 1 }),
      ev("C", "eval.verdict", "2026-12-06T03:00:00Z", { decision: "reject", headSha: "h3", findings: 1 }),
      ev("D", "eval.verdict", "2026-12-06T04:00:00Z", { decision: "accept", headSha: "h4", findings: 0 }),
      ev("E", "eval.verdict", "2026-12-05T23:00:00Z", { decision: "reject", headSha: "h5", findings: 1 }),
      ev("F", "eval.verdict", "2026-12-06T05:00:00Z", { decision: "reject", headSha: "h6", findings: 1 }),
    ],
  };
  const labels = [
    { taskId: "A", headSha: "h1", correct: true }, { taskId: "B", headSha: "h2", correct: false },
    { taskId: "D", headSha: "h4", correct: true }, // an accept is not a reject
    { taskId: "E", headSha: "h5", correct: true }, // the reject is outside the window
    { taskId: "F", headSha: "other", correct: true }, // a different head sha
  ];
  const w = dayWindow("2026-12-06", "UTC");
  const m = computeMetrics(buildInput(raw, labels), w).find((x) => x.name === "evaluator_catch_rate")!;
  // rejects in the window: A, B, C, F; judged: A (right), B (wrong); C and F nobody judged
  assert.deepEqual(m.status === "value" ? [m.value, m.numerator, m.denominator] : m.status, [1 / 2, 1, 2]);
  const none = computeMetrics(buildInput(raw), w).find((x) => x.name === "evaluator_catch_rate")!;
  assert.equal(none.status, "no_data");
  assert.match(none.note, /4 evaluator rejects in the window, none confirmed by a person/);
});

test("an unknown failure_class and a verdict with a bad decision are malformed", () => {
  seq = 0;
  const input = buildInput({
    tasks: [], runs: [], truncated: [],
    events: [
      ev("A", "task.blocked", "2026-12-06T01:00:00Z", { reason: "x", failure_class: "weird" }),
      ev("A", "task.transition", "2026-12-06T01:00:00Z", { from: "RUNNING", to: "BLOCKED", event: "e", failure_class: 3 }),
      ev("A", "eval.verdict", "2026-12-06T01:00:00Z", { decision: "maybe", headSha: "h", findings: 0 }),
      ev("A", "task.transition", "2026-12-06T01:00:00Z", { from: "RUNNING", to: "BLOCKED", event: "blocked", attempts: 0, infra: 0, reason: "x" }),
      ev("A", "task.transition", "2026-12-06T01:00:00Z", { from: "RUNNING", to: "VERIFYING", event: "done", attempts: 0, infra: 0, failure_class: "spec" }),
      ev("A", "task.blocked", "2026-12-06T01:00:00Z", { reason: "x" }), // old writers: no failure_class is accepted, and is not a spec block
    ],
  });
  assert.deepEqual(input.malformed.map((m) => m.type), ["task.blocked", "task.transition", "eval.verdict", "task.transition", "task.transition"]);
  assert.equal(input.events.length, 1);
});

test("cost per merged task is a lower bound, and says how many runs have no run.cost event", () => {
  seq = 0;
  const raw: RawRows = {
    tasks: [task("A", "2026-12-06T01:00:00Z")], truncated: [],
    runs: [run(1, "A"), run(2, "A"), run(3, "A")],
    events: [cost("A", "2026-12-06T01:30:00Z", 1, 1), merged("A", "2026-12-06T02:00:00Z")],
  };
  const m = computeMetrics(buildInput(raw), dayWindow("2026-12-06", "UTC")).find((x) => x.name === "cost_per_merged_task")!;
  assert.equal(m.status, "value");
  assert.deepEqual(m.status === "value" ? m.lowerBound : null, { unpricedRuns: 2, runs: 3 });
  const full = computeMetrics(buildInput({ ...raw, runs: [run(1, "A")] }), dayWindow("2026-12-06", "UTC")).find((x) => x.name === "cost_per_merged_task")!;
  assert.equal(full.status === "value" ? full.lowerBound : "x", undefined);
});

test("while no merge by the engine was ever recorded the rate has no value and says why, not a 0 percent", () => {
  seq = 0;
  const raw: RawRows = { tasks: [task("H", "2026-12-06T01:00:00Z")], runs: [], truncated: [], events: [merged("H", "2026-12-06T02:00:00Z", "human")] };
  const m = computeMetrics(buildInput(raw), dayWindow("2026-12-06", "UTC")).find((x) => x.name === "autonomous_completion_rate");
  assert.equal(m?.status, "no_source");
  assert.match(m?.note ?? "", /does not merge by itself/);
});

// ---- the unit is the task with all its versions, the cohort is every task that ended (#201) ----
const transition = (id: string, at: string, to: string) => ev(id, "task.transition", at, { from: "RUNNING", event: "x", to, attempts: 0, infra: 0, ...(to === "BLOCKED" ? { reason: "r", failure_class: "spec" } : {}) });
const interv = (id: string, at: string, kind: string, by = "alice") => ev(id, "human.intervention", at, { kind, by });
const claimed = (id: string, at = "2026-12-05T01:00:00Z") => ev(id, "task.claimed", at, { worker: "w", leaseUntil: "x" });
const day = () => dayWindow("2026-12-06", "UTC");
const at = (ms: readonly Metric[], name: MetricName): Metric => ms.find((m) => m.name === name)!;
const rowsOf = (events: RawEvent[], tasks: { id: string; status: string }[]): RawRows => ({ tasks: tasks.map((t) => ({ ...task(t.id, "2026-12-05T01:00:00Z"), status: t.status })), runs: [], truncated: [], events });

test("a task that was cancelled counts in the cohort, and the intervention that cancelled it counts", () => {
  seq = 0;
  const raw = rowsOf([
    merged("E", "2026-12-05T01:00:00Z"), // the engine has merged before: the rate has a meaning
    merged("A", "2026-12-06T02:00:00Z"),
    claimed("B"), transition("B", "2026-12-06T03:00:00Z", "CANCELLED"), interv("B", "2026-12-06T03:00:00Z", "new_version_after_claim"),
  ], [{ id: "A", status: "MERGED" }, { id: "B", status: "CANCELLED" }]);
  const ms = computeMetrics(buildInput(raw), day());
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0.5, numerator: 1, denominator: 2 });
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 0.5, numerator: 1, denominator: 2 });
});

test("all versions of a ticket are one task: an intervention on v1 counts for v2's merge, and a replaced v1 is not a task of its own", () => {
  seq = 0;
  const raw = rowsOf([
    merged("E", "2026-12-05T01:00:00Z"),
    claimed("T@v1"), transition("T@v1", "2026-12-06T01:00:00Z", "CANCELLED"), interv("T@v1", "2026-12-06T01:00:00Z", "new_version_after_claim"),
    merged("T@v2", "2026-12-06T05:00:00Z"),
  ], [{ id: "T@v1", status: "CANCELLED" }, { id: "T@v2", status: "MERGED" }]);
  const ms = computeMetrics(buildInput(raw), day());
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 1, numerator: 1, denominator: 1 });
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0, numerator: 0, denominator: 1 });
});

test("a cancelled version whose next version is still alive is not an ended task", () => {
  seq = 0;
  const raw = rowsOf([merged("E", "2026-12-05T01:00:00Z"), transition("T@v1", "2026-12-06T01:00:00Z", "CANCELLED")], [{ id: "T@v1", status: "CANCELLED" }, { id: "T@v2", status: "RUNNING" }]);
  assert.equal(at(computeMetrics(buildInput(raw), day()), "human_interventions_per_task").status, "no_data");
});

test("an act whose doer is unknown counts as a person's", () => {
  seq = 0;
  const raw = rowsOf([merged("E", "2026-12-05T01:00:00Z"), interv("A", "2026-12-06T01:00:00Z", "resume", "unknown"), merged("A", "2026-12-06T02:00:00Z")], [{ id: "A", status: "MERGED" }]);
  const ms = computeMetrics(buildInput(raw), day());
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0, numerator: 0, denominator: 1 });
});

test("a window that starts before the interventions were counted has no value and says why, never a plain 0 or a flattering rate", () => {
  seq = 0;
  const raw = rowsOf([merged("E", "2026-12-05T01:00:00Z"), merged("A", "2026-12-06T02:00:00Z")], [{ id: "A", status: "MERGED" }]);
  for (const [since, status] of [[new Date("2026-12-06T12:00:00Z"), "no_source"], [new Date("2026-12-06T00:00:00Z"), "value"], [null, "no_source"]] as const) {
    const ms = computeMetrics(buildInput(raw, [], since), day());
    assert.equal(at(ms, "autonomous_completion_rate").status, status, String(since));
    assert.equal(at(ms, "human_interventions_per_task").status, status, String(since));
  }
  assert.match(at(computeMetrics(buildInput(raw, [], new Date("2026-12-06T12:00:00Z")), day()), "human_interventions_per_task").note, /counted only since 2026-12-06T12:00:00.000Z/);
});

test("a ticket cancelled before its first claim is no finished task of the engine: it is not in the denominator, a claimed one is", () => {
  seq = 0;
  const raw = rowsOf([
    merged("E", "2026-12-05T01:00:00Z"), merged("A", "2026-12-06T02:00:00Z"),
    transition("U", "2026-12-06T03:00:00Z", "CANCELLED"), // a person closed a ticket nobody had claimed
    claimed("B"), transition("B", "2026-12-06T04:00:00Z", "CANCELLED"),
  ], [{ id: "A", status: "MERGED" }, { id: "U", status: "CANCELLED" }, { id: "B", status: "CANCELLED" }]);
  const ms = computeMetrics(buildInput(raw), day());
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0.5, numerator: 1, denominator: 2 }, "A and B, not U");
});

test("acts on the project count in the window they happened in, on whatever task they hang on, and are not part of any task's own count", () => {
  seq = 0;
  const raw = rowsOf([
    merged("E", "2026-12-05T01:00:00Z"),
    claimed("A"), interv("A", "2026-12-06T01:00:00Z", "resume"), merged("A", "2026-12-06T02:00:00Z"),
    interv("E", "2026-12-06T06:00:00Z", "breaker_reset"), // hangs on E, which ended the day before
    interv("E", "2026-12-05T06:00:00Z", "reverts_cleared"), // the day before: not in this window
  ], [{ id: "A", status: "MERGED" }, { id: "E", status: "MERGED" }]);
  const ms = computeMetrics(buildInput(raw), day());
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 2, numerator: 2, denominator: 1 }, "A's own resume plus the reset of the breaker made that day");
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 0, numerator: 0, denominator: 1 }, "A had a resume; the reset of the project does not touch A");
  const raw2 = rowsOf([merged("E", "2026-12-05T01:00:00Z"), claimed("A"), merged("A", "2026-12-06T02:00:00Z"), interv("E", "2026-12-06T06:00:00Z", "base_cursor_reset")], [{ id: "A", status: "MERGED" }, { id: "E", status: "MERGED" }]);
  assert.deepEqual(value(computeMetrics(buildInput(raw2), day()), "autonomous_completion_rate"), { value: 1, numerator: 1, denominator: 1 }, "an act on the project is not an intervention on the task A");
});

test("acts on the project and no task that ended: the count is shown with no rate, never 'no data' and never a division by zero", () => {
  seq = 0;
  const raw = rowsOf([merged("E", "2026-12-05T01:00:00Z"), interv("E", "2026-12-06T06:00:00Z", "breaker_reset")], [{ id: "E", status: "MERGED" }]);
  const m = at(computeMetrics(buildInput(raw), day()), "human_interventions_per_task");
  assert.equal(m.status, "count_only");
  if (m.status === "count_only") assert.equal(m.value, 1);
  assert.equal(at(computeMetrics(buildInput(rowsOf([], [])), day()), "human_interventions_per_task").status, "no_data", "nothing at all stays no data");
});

test("an act on the project that hangs on a task which ended in the window is counted once, on the project line, and does not make that task non-autonomous", () => {
  seq = 0;
  const raw = rowsOf([merged("E", "2026-12-05T01:00:00Z"), claimed("A"), interv("A", "2026-12-06T01:00:00Z", "reverts_cleared"), merged("A", "2026-12-06T02:00:00Z")], [{ id: "A", status: "MERGED" }, { id: "E", status: "MERGED" }]);
  const ms = computeMetrics(buildInput(raw), day());
  assert.deepEqual(value(ms, "human_interventions_per_task"), { value: 1, numerator: 1, denominator: 1 }, "once, not twice");
  assert.deepEqual(value(ms, "autonomous_completion_rate"), { value: 1, numerator: 1, denominator: 1 });
});
