import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAX_EVENT_TYPES, MAX_PROJECT_EVENTS, Store, StoreError } from "../store/index.ts";
import type { StoreEvent } from "../store/index.ts";
import { BREAKER_EVENT_LIMIT, BREAKER_EVENT_TYPES, BREAKER_THRESHOLD, REASON_CLASS, breakerResetEvent, evaluateBreaker as evalNewestFirst, projectBreaker } from "./breaker.ts";
import type { BreakerDecision } from "./breaker.ts";

/** Tests below list events oldest first, as they happened; the breaker reads newest first. */
const evaluateBreaker = (oldestFirst: StoreEvent[], threshold: number, complete = true): BreakerDecision => evalNewestFirst([...oldestFirst].reverse(), threshold, complete);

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
  assert.equal(d.status, "open");
  if (d.status !== "open") return;
  assert.equal(d.failureClass, "env");
  assert.deepEqual(d.tasks, ["t1", "t2", "t3"]);
  assert.match(d.notice, /Dispatch stopped.*3 tasks.*"env".*t1, t2, t3.*breaker_reset/);
});

test("N-1 failures leave it closed; the streak is reported", () => {
  const d = evaluateBreaker([blocked("t1", "env"), blocked("t2", "env")], 3);
  assert.deepEqual(d, { status: "closed", streak: { failureClass: "env", tasks: 2 } });
  assert.deepEqual(evaluateBreaker([], 3), { status: "closed", streak: null });
});

test("resets: a success, a failure of another class, an unclassified failure, and a person's reset", () => {
  const two = [blocked("t1", "env"), blocked("t2", "env")];
  assert.notEqual(evaluateBreaker([...two, ev("t3", "pr.opened", {}), blocked("t4", "env")], 3).status, "open", "pr.opened");
  assert.notEqual(evaluateBreaker([...two, ev("t3", "task.completed", {}), blocked("t4", "env")], 3).status, "open", "task.completed");
  assert.notEqual(evaluateBreaker([...two, ev("t3", "task.merged", {}), blocked("t4", "env")], 3).status, "open", "task.merged");
  assert.notEqual(evaluateBreaker([...two, ev("t3", "task.transition", { to: "AWAIT_HUMAN" }), blocked("t4", "env")], 3).status, "open", "transition");
  assert.notEqual(evaluateBreaker([...two, blocked("t3", "infra"), blocked("t4", "env")], 3).status, "open", "another class");
  assert.notEqual(evaluateBreaker([...two, ev("t3", "task.blocked", { reason: "head_not_pushed" }), blocked("t4", "env")], 3).status, "open", "unclassified");
  const r = breakerResetEvent("alice");
  assert.notEqual(evaluateBreaker([...two, blocked("t3", "env"), ev("t3", r.type, r.payload), blocked("t4", "env")], 3).status, "open", "reset");
  assert.equal(evaluateBreaker([...two, blocked("t3", "env")], 3).status, "open", "control: without any of them it is open");
});

test("it is closed again after the reset only for as long as fewer than N new failures follow", () => {
  const r = breakerResetEvent("alice");
  const e = [blocked("t1", "env"), blocked("t2", "env"), blocked("t3", "env"), ev("t3", r.type, r.payload), blocked("t4", "env"), blocked("t5", "env")];
  assert.notEqual(evaluateBreaker(e, 3).status, "open");
  assert.equal(evaluateBreaker([...e, blocked("t6", "env")], 3).status, "open");
});

test("other human interventions and unrelated events do not reset", () => {
  const e = [blocked("t1", "env"), ev("t1", "human.intervention", { kind: "comment", by: "a" }), ev("t1", "run.cost", {}), blocked("t2", "env")];
  assert.equal(evaluateBreaker(e, 2).status, "open");
});

test("one failure seen twice (task.blocked and the transition) counts once, also when the second event has less", () => {
  const e = [
    blocked("t1", "env"), ev("t1", "task.transition", { to: "BLOCKED", reason: "oops" }),
    ev("t2", "task.transition", { to: "BLOCKED", failure_class: "env" }), ev("t2", "task.blocked", { reason: "x" }),
  ];
  const d = evaluateBreaker(e, 2);
  assert.equal(d.status, "open");
  if (d.status !== "open") return;
  assert.deepEqual(d.tasks, ["t1", "t2"]);
  assert.notEqual(evaluateBreaker([blocked("t1", "env"), ev("t1", "task.transition", { to: "BLOCKED" })], 2).status, "open");
});

test("a task that is blocked twice in a row is one task of the streak", () => {
  assert.notEqual(evaluateBreaker([blocked("t1", "env"), blocked("t1", "env")], 2).status, "open");
  assert.equal(evaluateBreaker([blocked("t1", "env"), blocked("t1", "env"), blocked("t2", "env")], 2).status, "open");
});

test("the class comes from failure_class, else from a reason that names one class; any other value is unclassified", () => {
  assert.deepEqual(REASON_CLASS, { max_infra_retries: "infra", env_error: "env", policy: "policy", security: "security", spec: "spec" });
  const byReason = [ev("t1", "task.blocked", { reason: "env_error" }), ev("t2", "task.blocked", { reason: "env_error" })];
  assert.equal(evaluateBreaker(byReason, 2).status, "open");
  const bad = [ev("t1", "task.blocked", { failure_class: "toString" }), ev("t2", "task.blocked", { failure_class: "toString" })];
  assert.notEqual(evaluateBreaker(bad, 2).status, "open");
  assert.notEqual(evaluateBreaker([ev("t1", "task.blocked", null), ev("t2", "task.blocked", 5)], 2).status, "open");
});

test("threshold and reset arguments are checked", () => {
  for (const t of [0, -1, 1.5, Number.NaN]) assert.throws(() => evaluateBreaker([], t), RangeError);
  assert.throws(() => breakerResetEvent(""), RangeError);
});

test("the notice names at most ten tasks", () => {
  const e = Array.from({ length: 12 }, (_, i) => blocked(`t${i + 1}`, "env"));
  const d = evaluateBreaker(e, 12);
  assert.ok(d.status === "open" && d.tasks.length === 12 && !d.notice.includes("t2,") && d.notice.includes("t3, t4") && d.notice.includes("t12"));
});

test("the threshold is 3: three open it, two do not, through the default", () => {
  assert.equal(BREAKER_THRESHOLD, 3);
  const s = open();
  const fail = (t: string): void => { seed(s, "P", t); s.appendEvent({ taskId: t, type: "task.blocked", payload: { failure_class: "verify" } }); };
  fail("p1"); fail("p2");
  assert.equal(projectBreaker(s, "P").status, "closed");
  fail("p3");
  assert.equal(projectBreaker(s, "P").status, "open");
  s.close();
});

test("history longer than the limit: the answer stays right, or says undecided, never closed by silence", () => {
  const s = open();
  seed(s, "L", "ok1");
  s.appendEvent({ taskId: "ok1", type: "pr.opened", payload: {} });
  for (let i = 0; i < 30; i++) { seed(s, "L", `f${i}`); s.appendEvent({ taskId: `f${i}`, type: "task.blocked", payload: { failure_class: "env" } }); }
  assert.equal(projectBreaker(s, "L", 3, 4).status, "open", "decided inside the limit");
  assert.equal(projectBreaker(s, "L", 3, 31).status, "open");
  const big = projectBreaker(s, "L", 50, 10);
  assert.equal(big.status, "undecided", "30 failures, threshold 50, 10 read: not decided");
  assert.ok(big.status === "undecided" && big.read === 10 && /A person must look/.test(big.notice));
  assert.equal(projectBreaker(s, "L", 50, 31).status, "closed", "the whole history read (the success ends the streak)");
  assert.equal(projectBreaker(s, "L", 50, 32).status, "closed");
  s.close();
});

test("evaluateBreaker: incomplete input is undecided in each undecided shape, and an early boundary still decides", () => {
  const f = (t: string, c = "env"): StoreEvent => blocked(t, c);
  assert.equal(evalNewestFirst([], 3, false).status, "undecided");
  assert.equal(evalNewestFirst([], 3, true).status, "closed");
  assert.equal(evalNewestFirst([f("t2"), f("t1")], 3, false).status, "undecided");
  assert.equal(evalNewestFirst([f("t2"), f("t1")], 3, true).status, "closed");
  assert.equal(evalNewestFirst([ev("t9", "task.blocked", { reason: "max_attempts" })], 3, false).status, "closed", "no streak can start from an unclassified failure, whatever is older");
  assert.equal(evalNewestFirst([ev("t9", "task.blocked", { reason: "max_attempts" }), f("t1")], 3, false).status, "closed");
  assert.equal(evalNewestFirst([f("t2"), ev("t1", "pr.opened", {})], 3, false).status, "closed", "a success ends it");
  assert.equal(evalNewestFirst([ev("t3", "pr.opened", {}), f("t2")], 3, false).status, "closed", "newest is a success");
  assert.equal(evalNewestFirst([f("t3", "infra"), f("t2")], 3, false).status, "closed", "another class ends it");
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
  assert.equal(projectBreaker(s, "A", 3).status, "open", "A is stopped after the restart");
  assert.notEqual(projectBreaker(s, "B", 3).status, "open", "B has two failures only");
  assert.notEqual(projectBreaker(s, "C", 3).status, "open", "an unknown project");
  seed(s, "B", "b3");
  s.appendEvent({ taskId: "b3", type: "task.blocked", payload: { reason: "env_error", detail: "" } });
  assert.equal(projectBreaker(s, "B", 3).status, "open");
  assert.equal(projectBreaker(s, "A", 3).status, "open");
  s.appendEvent({ taskId: "a3", ...breakerResetEvent("owner") });
  assert.notEqual(projectBreaker(s, "A", 3).status, "open", "a reset on A");
  assert.equal(projectBreaker(s, "B", 3).status, "open", "does not reset B");
  s.close();
});

test("listProjectEvents: the project's events of the named types, newest first, limited, validated", () => {
  const s = open();
  seed(s, "A", "a1"); seed(s, "B", "b1");
  s.appendEvent({ taskId: "a1", type: "task.blocked", payload: 1 });
  s.appendEvent({ taskId: "b1", type: "task.blocked", payload: 2 });
  s.appendEvent({ taskId: "a1", type: "run.cost", payload: 3 });
  s.appendEvent({ taskId: "a1", type: "pr.opened", payload: 4 });
  s.appendEvent({ taskId: "a1", type: "pr.opened", payload: 5 });
  assert.deepEqual(s.listProjectEvents("A", BREAKER_EVENT_TYPES, 10).map((e) => e.payload), [5, 4, 1]);
  assert.deepEqual(s.listProjectEvents("A", BREAKER_EVENT_TYPES, 2).map((e) => e.payload), [5, 4]);
  assert.deepEqual(s.listProjectEvents("A", [], 5), []);
  for (const bad of [0, -1, 1.5, MAX_PROJECT_EVENTS + 1, Number.NaN]) assert.throws(() => s.listProjectEvents("A", ["x"], bad), /limit must be/, String(bad));
  assert.equal(s.listProjectEvents("A", ["x"], MAX_PROJECT_EVENTS).length, 0);
  assert.throws(() => s.listProjectEvents("A", Array.from({ length: MAX_EVENT_TYPES + 1 }, (_, i) => `t${i}`), 5), /event types/);
  assert.equal(s.listProjectEvents("A", Array.from({ length: MAX_EVENT_TYPES }, (_, i) => `t${i}`), 5).length, 0);
  assert.throws(() => s.listProjectEvents("", ["x"], 5));
  for (const bad of [[1], [null], [{}], ["a", undefined]]) assert.throws(() => s.listProjectEvents("A", bad as never, 5), (e: unknown) => e instanceof StoreError && e.code === "INVALID_ARGUMENT", JSON.stringify(bad));
  s.close();
});

test("the default limit is a real bound", () => {
  assert.ok(BREAKER_EVENT_LIMIT >= 1 && BREAKER_EVENT_LIMIT <= MAX_PROJECT_EVENTS);
});
