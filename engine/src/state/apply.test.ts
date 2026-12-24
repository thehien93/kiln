import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";
import { Store, StoreError } from "../store/index.ts";
import { applyTransition, assertTransition, transitionCommit } from "./apply.ts";
import { baseContext, lastBlock, taskView } from "./context.ts";
import { decide } from "./decide.ts";
import { LIMITS, REDACT } from "./test-kit.ts";
import type { DecideContext, Transition } from "./types.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-state-"));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
let tick = 0;
let path = "";
let store: Store;
beforeEach(() => {
  tick = 0;
  path = join(dir, `db-${n++}.sqlite`);
  store = Store.open(path, { clock: () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000) });
  store.createTask({ id: "T1", project: "p", maxRuns: 10, status: "VERIFYING" });
});

const ctx = (o: Partial<DecideContext> = {}): DecideContext => ({ ...baseContext(LIMITS, REDACT), ...o });
function step(event: string, c: Partial<DecideContext> = {}): Transition {
  const t = store.getTask("T1");
  assert.ok(t);
  const d = decide(taskView(t), { name: event }, ctx(c));
  assert.ok(d.kind === "transition", JSON.stringify(d));
  applyTransition(store, "T1", taskView(t), d);
  return d;
}
const transitionEvents = () => store.listEvents("T1").filter((e) => e.type === "task.transition");

test("state, stage, counters and the event are written together, with the frozen payload", () => {
  const d = step("verify-fail");
  const t = store.getTask("T1");
  assert.deepEqual([t?.status, t?.stage, t?.resumeStage, t?.attempts, t?.infra, t?.mergeLaps], ["RUNNING", "implement", null, 1, 0, 0]);
  const evs = store.listEvents("T1");
  assert.equal(evs.length, 1);
  assert.equal(evs[0]?.type, "task.transition");
  assert.deepEqual(evs[0]?.payload, { from: "VERIFYING", to: "RUNNING", event: "verify-fail", stage: "implement", attempts: 1, infra: 0 });
  assert.equal(d.to, "RUNNING");
});

test("a block writes reason and resumeStage; absent values are left out of the payload", () => {
  step("verify-fail");
  step("blocked");
  assert.deepEqual(transitionEvents().at(-1)?.payload, { from: "RUNNING", to: "BLOCKED", event: "blocked", resumeStage: "implement", attempts: 1, infra: 0, reason: "agent-blocked", failure_class: "spec" });
  assert.deepEqual(lastBlock(store.listEvents("T1")), { blockedFrom: "RUNNING", blockedReason: "agent-blocked" });
  assert.equal(store.getTask("T1")?.stage, null);
});

test("every transition writes exactly one event, and a refused decision writes none", () => {
  const steps: [string, Partial<DecideContext>][] = [["verify-fail", {}], ["done", {}], ["verify-pass", {}], ["accept", {}], ["needs-human", {}], ["review-allows", {}], ["merge-done", {}], ["learning-start", {}], ["reflect-finished", {}]];
  steps.forEach(([ev, c], i) => {
    step(ev, c);
    assert.equal(transitionEvents().length, i + 1, ev);
    assert.equal(store.listEvents("T1").length, i + 1, ev);
  });
  assert.equal(store.getTask("T1")?.status, "DONE");
  const t = store.getTask("T1");
  assert.ok(t);
  const before = store.listEvents("T1").length;
  const refused = decide(taskView(t), { name: "claim" }, ctx());
  assert.equal(refused.kind, "refused");
  assert.equal(store.listEvents("T1").length, before);
});

test("expected-from check: a change made after the decision makes the write fail and nothing is overwritten", () => {
  const seen = store.getTask("T1");
  assert.ok(seen);
  const d = decide(taskView(seen), { name: "verify-fail" }, ctx());
  assert.ok(d.kind === "transition");
  store.incrementCounter("T1", "attempts"); // another writer moved the counter
  assert.throws(() => applyTransition(store, "T1", taskView(seen), d), (e) => e instanceof StoreError && e.code === "STALE_TRANSITION");
  const t = store.getTask("T1");
  assert.deepEqual([t?.status, t?.attempts], ["VERIFYING", 1]);
  assert.equal(store.listEvents("T1").length, 0);
});

test("two decisions from the same snapshot: only the first is applied (same state, a self loop included)", () => {
  step("verify-fail"); // RUNNING[implement]
  const seen = store.getTask("T1");
  assert.ok(seen);
  const a = decide(taskView(seen), { name: "crash" }, ctx());
  const b = decide(taskView(seen), { name: "crash" }, ctx());
  assert.ok(a.kind === "transition" && b.kind === "transition");
  applyTransition(store, "T1", taskView(seen), a);
  assert.throws(() => applyTransition(store, "T1", taskView(seen), b), (e) => e instanceof StoreError && e.code === "STALE_TRANSITION");
  assert.equal(store.getTask("T1")?.infra, 1);
  assert.equal(transitionEvents().length, 2);
});

test("a run reserved after the decision also makes the write stale (the ceiling used the old count)", () => {
  const seen = store.getTask("T1");
  assert.ok(seen);
  const d = decide(taskView(seen), { name: "verify-pass" }, ctx());
  assert.ok(d.kind === "transition");
  store.reserveRun("T1", "implementer");
  assert.throws(() => applyTransition(store, "T1", taskView(seen), d), (e) => e instanceof StoreError && e.code === "STALE_TRANSITION");
});

test("a missing task is TASK_NOT_FOUND, and a transition that does not fit the seen state is refused before any write", () => {
  const seen = store.getTask("T1");
  assert.ok(seen);
  const d = decide(taskView(seen), { name: "verify-pass" }, ctx());
  assert.ok(d.kind === "transition");
  assert.throws(() => applyTransition(store, "nope", taskView(seen), d), (e) => e instanceof StoreError && e.code === "TASK_NOT_FOUND");
  assert.throws(() => applyTransition(store, "T1", { ...taskView(seen), state: "QUEUED" }, d), TypeError);
  assert.equal(store.listEvents("T1").length, 0);
});

function sabotage(sql: string): void {
  const raw = new DatabaseSync(path);
  raw.exec(sql);
  raw.close();
}

test("crash between the steps is impossible: when the event cannot be written the state does not change", () => {
  sabotage("CREATE TRIGGER no_transition_events BEFORE INSERT ON events WHEN NEW.type = 'task.transition' BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  const seen = store.getTask("T1");
  assert.ok(seen);
  const d = decide(taskView(seen), { name: "verify-fail" }, ctx());
  assert.ok(d.kind === "transition");
  assert.throws(() => applyTransition(store, "T1", taskView(seen), d), (e) => e instanceof StoreError && e.code === "SQLITE");
  const t = store.getTask("T1");
  assert.deepEqual([t?.status, t?.stage, t?.attempts], ["VERIFYING", null, 0]);
  assert.equal(store.listEvents("T1").length, 0);
});

test("crash between the steps is impossible: when the state cannot be written no event appears", () => {
  sabotage("CREATE TRIGGER no_state_change BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  const seen = store.getTask("T1");
  assert.ok(seen);
  const d = decide(taskView(seen), { name: "verify-fail" }, ctx());
  assert.ok(d.kind === "transition");
  assert.throws(() => applyTransition(store, "T1", taskView(seen), d), StoreError);
  assert.equal(store.listEvents("T1").length, 0);
  assert.equal(store.getTask("T1")?.status, "VERIFYING");
});

test("lastBlock: the last entry into BLOCKED gives the origin; only a head-diverged while BLOCKED replaces the reason", () => {
  const ev = (p: object) => ({ type: "task.transition", payload: p });
  const events = [
    ev({ from: "RUNNING", to: "BLOCKED", reason: "agent-blocked" }),
    { type: "task.blocked", payload: { reason: "other" } },
    ev({ from: "BLOCKED", to: "BLOCKED", event: "head-diverged", reason: "head-diverged" }),
  ];
  assert.deepEqual(lastBlock(events), { blockedFrom: "RUNNING", blockedReason: "head-diverged" });
  assert.deepEqual(lastBlock([...events, ev({ from: "BLOCKED", to: "BLOCKED", event: "deps-unsatisfied", reason: "spec" })]), { blockedFrom: "RUNNING", blockedReason: "head-diverged" });
  assert.deepEqual(lastBlock([...events, ev({ from: "BLOCKED", to: "QUEUED" }), ev({ from: "MERGE_QUEUED", to: "BLOCKED", reason: "max-merge-laps" })]), { blockedFrom: "MERGE_QUEUED", blockedReason: "max-merge-laps" });
  assert.deepEqual(lastBlock([]), { blockedFrom: null, blockedReason: null });
  assert.deepEqual(lastBlock([{ type: "task.blocked", payload: { reason: "x" } }, ev({ from: "ZOMBIE", to: "BLOCKED" })]), { blockedFrom: null, blockedReason: null });
});

test("a blocked task resumes through the stored block record", () => {
  step("verify-fail");
  step("crash");
  step("head-diverged");
  const t = store.getTask("T1");
  assert.ok(t);
  const { blockedFrom, blockedReason } = lastBlock(store.listEvents("T1"));
  const d = decide(taskView(t), { name: "resume" }, ctx({ blockedFrom, blockedReason }));
  assert.ok(d.kind === "transition" && d.rowId === "resume-adopt-head" && d.resumeStage === "verify");
});

test("a transition built by hand is refused before anything is written: unknown state, missing or stray failure class, unknown event", () => {
  const seen = store.getTask("T1");
  assert.ok(seen);
  const view = taskView(seen);
  const good = decide(view, { name: "verify-fail" }, ctx());
  const blocked = decide(view, { name: "policy-violation" }, ctx());
  assert.ok(good.kind === "transition" && blocked.kind === "transition");
  const cases: [string, unknown][] = [
    ["status BANANA", { ...good, to: "BANANA" }],
    ["from BANANA", { ...good, from: "BANANA" }],
    ["BLOCKED without a failure class", { ...blocked, failureClass: undefined }],
    ["BLOCKED with an unknown class", { ...blocked, failureClass: "sad" }],
    ["BLOCKED without a reason", { ...blocked, reason: undefined }],
    ["a failure class on a state that is not BLOCKED", { ...good, failureClass: "verify" }],
    ["a reason on a state that is not BLOCKED", { ...good, reason: "x" }],
    ["an unknown event", { ...good, event: "teleport" }],
    ["RUNNING without a stage", { ...good, stage: null }],
    ["a negative counter", { ...good, attempts: -1 }],
    ["an ESC in the reason", { ...blocked, reason: "pol\u001b[31micy" }],
    ["a hidden bidi character in the detail", { ...good, detail: "a\u202eb" }],
    ["a detail of 501 bytes", { ...good, detail: "x".repeat(501) }],
    ["a detail of 5000 characters", { ...good, detail: "x".repeat(5000) }],
    ["a detail of 167 three-byte characters (501 bytes)", { ...good, detail: "\u20ac".repeat(167) }],
    ["a reason over the byte limit", { ...blocked, reason: "r".repeat(501) }],
    ["a detail that is not text", { ...good, detail: 7 }],
  ];
  for (const [name, t] of cases) {
    assert.throws(() => applyTransition(store, "T1", view, t as Transition), (e) => e instanceof StoreError && e.code === "INVALID_ARGUMENT", name);
    // the check of the state module alone, so the store's own check cannot hide a missing one here
    assert.throws(() => assertTransition(t as Transition), (e) => e instanceof StoreError && e.code === "INVALID_ARGUMENT", `assertTransition: ${name}`);
  }
  assertTransition(good);
  assertTransition(blocked);
  assert.equal(store.listEvents("T1").length, 0);
  assert.equal(store.getTask("T1")?.status, "VERIFYING");
});

test("Store.commitTransition checks the same itself, for a caller that skips applyTransition", () => {
  const base = { taskId: "T1", expected: { status: "VERIFYING", stage: null, resumeStage: null, attempts: 0, infra: 0, mergeLaps: 0, maxRuns: 10, runs: 0 }, eventType: "task.transition" };
  const next = { status: "BLOCKED", stage: null, resumeStage: null, attempts: 0, infra: 0, mergeLaps: 0, maxRuns: 10 };
  const payload = { from: "VERIFYING", to: "BLOCKED", event: "policy-violation", attempts: 0, infra: 0, reason: "policy", failure_class: "policy" };
  const refused = (c: object) => assert.throws(() => store.commitTransition({ ...base, next, payload, ...c } as never), (e) => e instanceof StoreError && e.code === "INVALID_ARGUMENT");
  const { failure_class: _fc, reason: _r, ...open } = payload;
  refused({ next: { ...next, status: "BANANA" }, payload: { ...open, to: "BANANA" } });
  refused({ payload: { ...payload, failure_class: undefined } });
  refused({ payload: { ...payload, failure_class: "sad" } });
  refused({ payload: { ...payload, reason: "" } });
  refused({ next: { ...next, status: "RUNNING", stage: "plan" }, payload: { ...payload, to: "RUNNING" } });
  refused({ eventType: "task.something" });
  refused({ payload: { ...payload, to: "QUEUED" } });
  refused({ payload: { ...payload, reason: "p\u001b[2Jolicy" } });
  refused({ payload: { ...payload, detail: "d".repeat(5000) } });
  refused({ payload: { ...payload, detail: "\u20ac".repeat(167) } });
  assert.equal(store.listEvents("T1").length, 0);
  assert.equal(store.getTask("T1")?.status, "VERIFYING");
  // exactly at the limit, in bytes, is accepted
  store.commitTransition({ ...base, next, payload: { ...payload, detail: "\u20ac".repeat(166) + "xx" } } as never);
  assert.equal(store.getTask("T1")?.status, "BLOCKED");
});

test("a new task starts in INTAKE", () => {
  assert.equal(store.createTask({ id: "T9", project: "p", maxRuns: 1 }).status, "INTAKE");
});

test("the database refuses a status that is not a state, on insert and on update", () => {
  const raw = new DatabaseSync(path);
  assert.throws(() => raw.exec("UPDATE tasks SET status = 'BANANA' WHERE id = 'T1'"), /unknown task state/);
  assert.throws(() => raw.exec("INSERT INTO tasks (id, project, status, max_runs, created_at, updated_at) VALUES ('T2', 'p', 'BANANA', 1, 'x', 'x')"), /unknown task state/);
  raw.exec("UPDATE tasks SET status = 'BLOCKED' WHERE id = 'T1'");
  raw.close();
  assert.equal(store.getTask("T1")?.status, "BLOCKED");
});

test("transitionCommit builds the commit without writing; committing it is what applyTransition does", () => {
  const seen = store.getTask("T1");
  assert.ok(seen);
  const d = decide(taskView(seen), { name: "verify-fail" }, ctx());
  assert.ok(d.kind === "transition");
  const commit = transitionCommit("T1", taskView(seen), d);
  assert.equal(store.listEvents("T1").length, 0);
  assert.equal(store.getTask("T1")?.status, "VERIFYING");
  assert.deepEqual([commit.taskId, commit.eventType, commit.next.status, commit.expected.status], ["T1", "task.transition", "RUNNING", "VERIFYING"]);
  store.commitTransition(commit);
  assert.deepEqual(store.listEvents("T1").map((e) => e.payload), [{ from: "VERIFYING", to: "RUNNING", event: "verify-fail", stage: "implement", attempts: 1, infra: 0 }]);
  assert.throws(() => transitionCommit("T1", taskView(seen), { ...d, event: "teleport" } as Transition), (e) => e instanceof StoreError);
});
