import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { StoreError, Store } from "../store/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
import { LEASE_MS, makeDeps, makeRunning, manualClock, tempDb } from "./testkit.ts";

const db = tempDb("claim");
after(() => db.cleanup());
let n = 0;
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  store = Store.open(`${db.dir}/c-${n++}.sqlite`, { clock: clock.now });
});

const events = (id: string, type: string) => store.listEvents(id).filter((e) => e.type === type);

test("claim writes the lease, the fencing token, task.claimed and the QUEUED -> PREPARING transition together", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 5, status: "QUEUED" });
  const { claimed } = dispatchNext(makeDeps(store, clock.now), "w1");
  assert.ok(claimed);
  const t = store.getTask("T1")!;
  assert.deepEqual([t.status, t.leaseOwner, t.fence, t.leaseUntil], ["PREPARING", "w1", 1, new Date(clock.ms() + LEASE_MS).toISOString()]);
  assert.deepEqual(events("T1", "task.claimed").map((e) => e.payload), [{ worker: "w1", leaseUntil: t.leaseUntil }]);
  const tr = events("T1", "task.transition");
  assert.equal(tr.length, 1);
  assert.deepEqual(tr[0]!.payload, { from: "QUEUED", to: "PREPARING", event: "claim", attempts: 0, infra: 0 });
});

test("a second dispatch does not hand out a task that is already leased", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 5, status: "QUEUED" });
  const d = makeDeps(store, clock.now);
  assert.ok(dispatchNext(d, "w1").claimed);
  assert.equal(dispatchNext(d, "w2").claimed, null);
  assert.equal(events("T1", "task.claimed").length, 1);
});

test("a claim built on a stale view writes nothing: no lease, no event (rolled back as a whole)", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 5, status: "QUEUED" });
  const d = makeDeps(store, clock.now);
  // Another writer moves the task between the read and the claim.
  const racing = { ...d, mayDispatch: () => { store.incrementCounter("T1", "attempts"); return { allow: true } as const; } };
  const res = dispatchNext(racing, "w1");
  assert.equal(res.claimed, null);
  assert.deepEqual(res.skipped.map((s) => s.reason), ["lost-race"]);
  const t = store.getTask("T1")!;
  assert.deepEqual([t.status, t.leaseOwner, t.fence, t.attempts], ["QUEUED", null, 0, 1]);
  assert.equal(events("T1", "task.claimed").length, 0);
});

test("order: priority first, then oldest", () => {
  store.createTask({ id: "old-low", project: "p", maxRuns: 5, status: "QUEUED" });
  clock.advance(1000);
  store.createTask({ id: "new-high", project: "p", maxRuns: 5, priority: 5, status: "QUEUED" });
  clock.advance(1000);
  store.createTask({ id: "new-low", project: "p", maxRuns: 5, status: "QUEUED" });
  const d = makeDeps(store, clock.now);
  const order = [1, 2, 3].map((i) => dispatchNext(d, `w${i}`).claimed?.task.id);
  assert.deepEqual(order, ["new-high", "old-low", "new-low"]);
});

test("a task whose depends_on is not satisfied is skipped, a later one runs; a merge event releases it", () => {
  store.createTask({ id: "dep#1", project: "p", maxRuns: 5, status: "MERGED" });
  store.createTask({ id: "blocked", project: "p", maxRuns: 5, priority: 9, status: "QUEUED" });
  clock.advance(1000);
  store.createTask({ id: "free", project: "p", maxRuns: 5, status: "QUEUED" });
  const d = makeDeps(store, clock.now, { dependsOn: (t) => (t.id === "blocked" ? ["dep#1"] : []) });
  const first = dispatchNext(d, "w1");
  assert.equal(first.claimed?.task.id, "free");
  assert.deepEqual(first.skipped, [{ taskId: "blocked", reason: "deps" }]);
  // the state MERGED alone does not satisfy it (spec 3: by merge SHA, never by state)
  assert.equal(dispatchNext(d, "w2").claimed, null);
  store.appendEvent({ taskId: "dep#1", type: "task.merged", payload: { mergeSha: "a1", prHeadSha: "h", builtOn: [], by: "engine" } });
  assert.equal(dispatchNext(d, "w2").claimed?.task.id, "blocked");
});

test("a revert of the prerequisite's merge makes the dependent wait again", () => {
  store.createTask({ id: "dep#1", project: "p", maxRuns: 5, status: "REVERTED" });
  store.createTask({ id: "T", project: "p", maxRuns: 5, status: "QUEUED" });
  store.appendEvent({ taskId: "dep#1", type: "task.merged", payload: { mergeSha: "a1", prHeadSha: "h", builtOn: [], by: "engine" } });
  store.appendEvent({ taskId: "dep#1", type: "task.reverted", payload: { sha: "a1" } });
  const d = makeDeps(store, clock.now, { dependsOn: (t) => (t.id === "T" ? ["dep#1"] : []) });
  assert.deepEqual(dispatchNext(d, "w1").skipped, [{ taskId: "T", reason: "deps" }]);
});

test("paused project is skipped; the hook can refuse with a reason and is asked only about tasks that would run", () => {
  store.createTask({ id: "paused", project: "stopped", maxRuns: 5, priority: 9, status: "QUEUED" });
  store.createTask({ id: "refused", project: "p", maxRuns: 5, priority: 5, status: "QUEUED" });
  store.createTask({ id: "ok", project: "p", maxRuns: 5, status: "QUEUED" });
  const asked: string[] = [];
  const d = makeDeps(store, clock.now, {
    isPaused: (p) => p === "stopped",
    mayDispatch: (t) => { asked.push(t.id); return t.id === "refused" ? { allow: false, reason: "budget" } : { allow: true }; },
  });
  const r = dispatchNext(d, "w1");
  assert.equal(r.claimed?.task.id, "ok");
  assert.deepEqual(r.skipped, [{ taskId: "paused", reason: "paused" }, { taskId: "refused", reason: "hook", detail: "budget" }]);
  assert.deepEqual(asked, ["refused", "ok"]);
});

test("limits: per project and global count live leases", () => {
  for (const id of ["a1", "a2", "a3"]) store.createTask({ id, project: "A", maxRuns: 5, status: "QUEUED" });
  for (const id of ["b1", "b2"]) store.createTask({ id, project: "B", maxRuns: 5, status: "QUEUED" });
  const d = makeDeps(store, clock.now, { limits: { global: 3, perProject: 2 } });
  const got = [1, 2, 3, 4].map((i) => dispatchNext(d, `w${i}`));
  assert.deepEqual(got.map((g) => g.claimed?.task.id ?? null), ["a1", "a2", "b1", null]);
  assert.ok(got[3]!.skipped.every((s) => s.reason === "limit-global"));
  const projectOnly = makeDeps(store, clock.now, { limits: { global: 9, perProject: 2 } });
  const r = dispatchNext(projectOnly, "w9");
  assert.equal(r.claimed?.task.id, "b2");
  assert.deepEqual(r.skipped, [{ taskId: "a3", reason: "limit-project" }]);
});

test("worker death: the lease runs out, the task takes the crash row (one infra retry) and is dispatched again with a new token", () => {
  makeRunning(store, "T1");
  const d = makeDeps(store, clock.now);
  const first = dispatchNext(d, "dead")!.claimed!;
  assert.equal(first.task.status, "RUNNING");
  assert.equal(first.fence, 1);
  assert.deepEqual(reapExpired(d), [], "a live lease is never reaped");
  clock.advance(LEASE_MS + 1);
  assert.deepEqual(reapExpired(d), ["T1"]);
  const reaped = store.getTask("T1")!;
  assert.deepEqual([reaped.status, reaped.stage, reaped.infra, reaped.leaseOwner, reaped.fence], ["RUNNING", "implement", 1, null, 2]);
  const second = dispatchNext(d, "alive").claimed!;
  assert.deepEqual([second.task.id, second.fence, second.task.leaseOwner], ["T1", 3, "alive"]);
  assert.deepEqual(events("T1", "task.claimed").map((e) => (e.payload as { worker: string }).worker), ["dead", "alive"]);
  assert.equal(store.getTask("T1")!.infra, 1);
});

test("an abandoned PREPARING task takes the infra-error row; repeated deaths hit the infra ceiling and BLOCK", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 9, status: "QUEUED" });
  const d = makeDeps(store, clock.now);
  for (let i = 0; i < 2; i++) {
    assert.ok(dispatchNext(d, `w${i}`).claimed);
    clock.advance(LEASE_MS + 1);
    reapExpired(d);
    assert.equal(store.getTask("T1")!.status, "PREPARING");
  }
  assert.equal(store.getTask("T1")!.infra, 2);
  assert.ok(dispatchNext(d, "w3").claimed);
  clock.advance(LEASE_MS + 1);
  reapExpired(d);
  const t = store.getTask("T1")!;
  assert.deepEqual([t.status, t.infra, t.leaseOwner], ["BLOCKED", 3, null]);
  assert.equal(dispatchNext(d, "w4").claimed, null);
});

test("a task whose worker finished a step and released is dispatched again without an infra charge", () => {
  makeRunning(store, "T1");
  const d = makeDeps(store, clock.now);
  const c = dispatchNext(d, "w1").claimed!;
  assert.equal(store.releaseLease("T1", c.fence), true);
  const again = dispatchNext(d, "w2").claimed!;
  assert.deepEqual([again.fence, store.getTask("T1")!.infra], [2, 0]);
});

test("claimLease refuses a live lease, and a QUEUED task without its transition", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 5, status: "QUEUED" });
  assert.throws(() => store.claimLease({ taskId: "T1", worker: "w", leaseUntil: "2030-01-01T00:00:00.000Z" }), (e) => e instanceof StoreError && e.code === "INVALID_ARGUMENT");
});

test("the claim is one transaction: when its last write fails, the transition and the lease are rolled back too", () => {
  store.createTask({ id: "T1", project: "p", maxRuns: 5, status: "QUEUED" });
  const raw = new DatabaseSync(`${db.dir}/c-${n - 1}.sqlite`);
  raw.exec("CREATE TRIGGER fail_claimed BEFORE INSERT ON events WHEN NEW.type = 'task.claimed' BEGIN SELECT RAISE(ABORT, 'boom'); END");
  raw.close();
  assert.throws(() => dispatchNext(makeDeps(store, clock.now), "w1"));
  const t = store.getTask("T1")!;
  assert.deepEqual([t.status, t.leaseOwner, t.fence], ["QUEUED", null, 0]);
  assert.equal(events("T1", "task.transition").length, 0);
});

test("claimLease on a task whose lease is live is refused even without a transition; once it ran out it is granted", () => {
  makeRunning(store, "T1");
  const c = dispatchNext(makeDeps(store, clock.now), "A").claimed!;
  const until = new Date(clock.ms() + LEASE_MS).toISOString();
  assert.throws(() => store.claimLease({ taskId: "T1", worker: "B", leaseUntil: until }), (e) => e instanceof StoreError && e.code === "LEASE_HELD");
  assert.deepEqual([store.getTask("T1")!.leaseOwner, store.getTask("T1")!.fence], ["A", c.fence]);
  clock.advance(LEASE_MS + 1);
  assert.equal(store.claimLease({ taskId: "T1", worker: "B", leaseUntil: until }).fence, c.fence + 1);
});
