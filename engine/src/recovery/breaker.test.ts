import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Store } from "../store/index.ts";
import type { StoreEvent } from "../store/index.ts";
import { BREAKER_EVENT_TYPES, REASON_CLASS, breakerResetEvent, evaluateBreaker, projectBreaker } from "./breaker.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-breaker-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
let tick = 0;
const clock = (): Date => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000);
const open = (): Store => Store.open(join(dir, `b${n++}.sqlite`), { clock });

let seq = 0;
const ev = (taskId: string, type: string, payload: unknown): StoreEvent => ({ seq: ++seq, taskId, runId: null, type, payload, at: "t" });
const blocked = (t: string, cls: string): StoreEvent => ev(t, "task.blocked", { reason: "x", detail: "", failure_class: cls });

test("N consecutive tasks that fail with the same class stop the dispatch, with a notice for a person", () => {
  const d = evaluateBreaker([blocked("t1", "env"), blocked("t2", "env"), blocked("t3", "env")], 3);
  assert.ok(d.open);
  assert.equal(d.failureClass, "env");
  assert.deepEqual(d.tasks, ["t1", "t2", "t3"]);
  assert.match(d.notice, /Dispatch stopped.*3 tasks.*"env".*t1, t2, t3.*breaker_reset/);
});

test("N-1 failures leave it closed; the streak is reported", () => {
  const d = evaluateBreaker([blocked("t1", "env"), blocked("t2", "env")], 3);
  assert.deepEqual(d, { open: false, streak: { failureClass: "env", tasks: 2 } });
  assert.deepEqual(evaluateBreaker([], 3), { open: false, streak: null });
});

test("resets: a success, a failure of another class, an unclassified failure, and a person's reset", () => {
  const two = [blocked("t1", "env"), blocked("t2", "env")];
  assert.ok(!evaluateBreaker([...two, ev("t3", "pr.opened", {}), blocked("t4", "env")], 3).open, "pr.opened");
  assert.ok(!evaluateBreaker([...two, ev("t3", "task.completed", {}), blocked("t4", "env")], 3).open, "task.completed");
  assert.ok(!evaluateBreaker([...two, ev("t3", "task.merged", {}), blocked("t4", "env")], 3).open, "task.merged");
  assert.ok(!evaluateBreaker([...two, ev("t3", "task.transition", { to: "AWAIT_HUMAN" }), blocked("t4", "env")], 3).open, "transition");
  assert.ok(!evaluateBreaker([...two, blocked("t3", "infra"), blocked("t4", "env")], 3).open, "another class");
  assert.ok(!evaluateBreaker([...two, ev("t3", "task.blocked", { reason: "head_not_pushed" }), blocked("t4", "env")], 3).open, "unclassified");
  const r = breakerResetEvent("alice");
  assert.ok(!evaluateBreaker([...two, blocked("t3", "env"), ev("t3", r.type, r.payload), blocked("t4", "env")], 3).open, "reset");
  assert.ok(evaluateBreaker([...two, blocked("t3", "env")], 3).open, "control: without any of them it is open");
});

test("it is closed again after the reset only for as long as fewer than N new failures follow", () => {
  const r = breakerResetEvent("alice");
  const e = [blocked("t1", "env"), blocked("t2", "env"), blocked("t3", "env"), ev("t3", r.type, r.payload), blocked("t4", "env"), blocked("t5", "env")];
  assert.ok(!evaluateBreaker(e, 3).open);
  assert.ok(evaluateBreaker([...e, blocked("t6", "env")], 3).open);
});

test("other human interventions and unrelated events do not reset", () => {
  const e = [blocked("t1", "env"), ev("t1", "human.intervention", { kind: "comment", by: "a" }), ev("t1", "run.cost", {}), blocked("t2", "env")];
  assert.ok(evaluateBreaker(e, 2).open);
});

test("one failure seen twice (task.blocked and the transition) counts once, also when the second event has less", () => {
  const e = [
    blocked("t1", "env"), ev("t1", "task.transition", { to: "BLOCKED", reason: "oops" }),
    ev("t2", "task.transition", { to: "BLOCKED", failure_class: "env" }), ev("t2", "task.blocked", { reason: "x" }),
  ];
  const d = evaluateBreaker(e, 2);
  assert.ok(d.open);
  assert.deepEqual(d.tasks, ["t1", "t2"]);
  assert.ok(!evaluateBreaker([blocked("t1", "env"), ev("t1", "task.transition", { to: "BLOCKED" })], 2).open);
});

test("a task that is blocked twice in a row is one task of the streak", () => {
  assert.ok(!evaluateBreaker([blocked("t1", "env"), blocked("t1", "env")], 2).open);
  assert.ok(evaluateBreaker([blocked("t1", "env"), blocked("t1", "env"), blocked("t2", "env")], 2).open);
});

test("the class comes from failure_class, else from a reason that names one class; any other value is unclassified", () => {
  assert.deepEqual(REASON_CLASS, { max_infra_retries: "infra", env_error: "env", policy: "policy", security: "security", spec: "spec" });
  const byReason = [ev("t1", "task.blocked", { reason: "env_error" }), ev("t2", "task.blocked", { reason: "env_error" })];
  assert.ok(evaluateBreaker(byReason, 2).open);
  const bad = [ev("t1", "task.blocked", { failure_class: "toString" }), ev("t2", "task.blocked", { failure_class: "toString" })];
  assert.ok(!evaluateBreaker(bad, 2).open);
  assert.ok(!evaluateBreaker([ev("t1", "task.blocked", null), ev("t2", "task.blocked", 5)], 2).open);
});

test("threshold and reset arguments are checked", () => {
  for (const t of [0, -1, 1.5, Number.NaN]) assert.throws(() => evaluateBreaker([], t), RangeError);
  assert.throws(() => breakerResetEvent(""), RangeError);
});

test("the notice names at most ten tasks", () => {
  const e = Array.from({ length: 12 }, (_, i) => blocked(`t${i + 1}`, "env"));
  const d = evaluateBreaker(e, 3);
  assert.ok(d.open && d.tasks.length === 12 && !d.notice.includes("t2,") && d.notice.includes("t12"));
});

function seed(store: Store, project: string, task: string): void {
  store.createTask({ id: task, project, maxRuns: 5 });
}

test("from the store: it survives a restart and another project is not affected", () => {
  const path = join(dir, `restart-${n++}.sqlite`);
  let s = Store.open(path, { clock });
  for (const t of ["a1", "a2", "a3"]) { seed(s, "A", t); s.appendEvent({ taskId: t, type: "task.blocked", payload: { reason: "env_error", detail: "" } }); }
  for (const t of ["b1", "b2"]) { seed(s, "B", t); s.appendEvent({ taskId: t, type: "task.blocked", payload: { reason: "env_error", detail: "" } }); }
  s.close();
  s = Store.open(path, { clock });
  assert.ok(projectBreaker(s, "A", 3).open, "A is stopped after the restart");
  assert.ok(!projectBreaker(s, "B", 3).open, "B has two failures only");
  assert.ok(!projectBreaker(s, "C", 3).open, "an unknown project");
  seed(s, "B", "b3");
  s.appendEvent({ taskId: "b3", type: "task.blocked", payload: { reason: "env_error", detail: "" } });
  assert.ok(projectBreaker(s, "B", 3).open);
  assert.ok(projectBreaker(s, "A", 3).open);
  s.appendEvent({ taskId: "a3", ...breakerResetEvent("owner") });
  assert.ok(!projectBreaker(s, "A", 3).open, "a reset on A");
  assert.ok(projectBreaker(s, "B", 3).open, "does not reset B");
  s.close();
});

test("listProjectEvents reads only the project's events of the named types, in order, and no types means none", () => {
  const s = open();
  seed(s, "A", "a1"); seed(s, "B", "b1");
  s.appendEvent({ taskId: "a1", type: "task.blocked", payload: 1 });
  s.appendEvent({ taskId: "b1", type: "task.blocked", payload: 2 });
  s.appendEvent({ taskId: "a1", type: "run.cost", payload: 3 });
  s.appendEvent({ taskId: "a1", type: "pr.opened", payload: 4 });
  assert.deepEqual(s.listProjectEvents("A", BREAKER_EVENT_TYPES).map((e) => e.payload), [1, 4]);
  assert.deepEqual(s.listProjectEvents("A", []), []);
  assert.deepEqual(s.listProjectEvents("A", BREAKER_EVENT_TYPES, 1).map((e) => e.payload), [4]);
  assert.throws(() => s.listProjectEvents("", ["x"]));
  s.close();
});
