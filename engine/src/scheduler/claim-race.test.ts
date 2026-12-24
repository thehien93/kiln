import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { projectBreaker } from "../recovery/index.ts";
import { Store, listTasks, withFence, type Task } from "../store/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
import { breakerGate } from "./gate.ts";
import { LEASE_MS, makeDeps, makeRunning, manualClock, queued, step, tempDb } from "./testkit.ts";

const db = tempDb("race");
after(() => db.cleanup());
let n = 0;
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  store = Store.open(`${db.dir}/r-${n++}.sqlite`, { clock: clock.now });
});
const claimedEvents = (id: string) => store.listEvents(id).filter((e) => e.type === "task.claimed").length;

// The hook `mayDispatch` runs after the snapshot and before the claim: it plays "something else happened in between".
const cases: ReadonlyArray<readonly [string, (s: Store) => void]> = [
  ["blocked", (s) => step(s, "T1", "blocked")],
  ["cancelled (ticket edited after a claim)", (s) => step(s, "T1", "ticket-edited", { everClaimed: true })],
];

for (const [name, change] of cases) {
  test(`a task that is ${name} between the snapshot and the claim is not claimed: no lease, no event, no cost (active task)`, () => {
    makeRunning(store, "T1");
    const d = makeDeps(store, { mayDispatch: () => { change(store); return { allow: true }; } });
    const r = dispatchNext(d, "w1");
    assert.equal(r.claimed, null);
    assert.deepEqual(r.skipped, [{ taskId: "T1", reason: "lost-race" }]);
    const t = store.getTask("T1")!;
    assert.deepEqual([t.leaseOwner, t.fence], [null, 0]);
    assert.equal(claimedEvents("T1"), 0);
  });
}

test("a QUEUED task whose ticket is edited between the snapshot and the claim is not claimed", () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const d = makeDeps(store, { mayDispatch: () => { step(store, "T1", "ticket-edited"); return { allow: true }; } });
  assert.equal(dispatchNext(d, "w1").claimed, null);
  const t = store.getTask("T1")!;
  assert.deepEqual([t.status, t.leaseOwner, t.fence], ["INTAKE", null, 0]);
  assert.equal(claimedEvents("T1"), 0);
});

test("a project paused between the snapshot and the claim: the claim itself refuses, inside its transaction", () => {
  makeRunning(store, "T1");
  let asked = 0;
  const d = makeDeps(store, { isPaused: () => ++asked > 1 });
  const r = dispatchNext(d, "w1");
  assert.equal(asked, 2, "asked once when choosing and once inside the claim");
  assert.equal(r.claimed, null);
  assert.deepEqual([store.getTask("T1")!.leaseOwner, claimedEvents("T1")], [null, 0]);
});

test("lease boundary: at exactly lease_until the lease is still live (nobody reaps it, writes pass, it counts for the limits); one millisecond later it is not", () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  queued(store, { id: "T2", project: "p", maxRuns: 5 });
  const d = makeDeps(store, { limits: { global: 1, perProject: 5 } });
  const c = dispatchNext(d, "w1").claimed!;
  clock.advance(LEASE_MS);
  assert.deepEqual(reapExpired(d), []);
  const r = dispatchNext(d, "w2");
  assert.deepEqual([r.claimed, r.skipped], [null, [{ taskId: "T2", reason: "limit-global" }]]);
  withFence(store, "T1", c.fence, () => store.appendEvent({ taskId: "T1", type: "agent.note" }));
  clock.advance(1);
  assert.throws(() => withFence(store, "T1", c.fence, () => store.appendEvent({ taskId: "T1", type: "late" })), /lease/);
  assert.deepEqual(reapExpired(d), ["T1"]);
});

test("a task with an expired lease that nobody reaped is not handed out without its crash row", () => {
  makeRunning(store, "T1");
  const d = makeDeps(store);
  dispatchNext(d, "dead");
  clock.advance(LEASE_MS + 1);
  assert.equal(dispatchNext(d, "other").claimed, null, "reap first");
  assert.equal(listTasks(store).find((t) => t.id === "T1")!.infra, 0);
  reapExpired(d);
  assert.equal(store.getTask("T1")!.infra, 1);
});

const dep = { taskId: "dep#1", type: "task.merged", payload: { mergeSha: "a1", prHeadSha: "h", builtOn: [], by: "human" } };

test("a prerequisite reverted between the snapshot and the claim: the claim's own transaction reads the events again, no claim, no event, no cost", () => {
  queued(store, { id: "dep#1", project: "p", maxRuns: 5 });
  queued(store, { id: "T1", project: "p", maxRuns: 5, priority: 5 });
  store.appendEvent({ taskId: "dep#1", type: dep.type, payload: dep.payload });
  let calls = 0;
  // calls: 1 = the dispatcher's check, 2 = the decision before the claim, 3 = the guard inside the claim transaction
  const dependsOn = (t: Task) => { if (t.id !== "T1") return []; if (++calls === 3) store.appendEvent({ taskId: "dep#1", type: "task.reverted", payload: { sha: "a1" } }); return ["dep#1"]; };
  const r = dispatchNext(makeDeps(store, { dependsOn }), "w1");
  assert.equal(calls, 3);
  assert.equal(r.claimed?.task.id, "dep#1", "only the prerequisite itself (no prerequisites of its own) is claimed");
  assert.deepEqual(r.skipped, [{ taskId: "T1", reason: "lost-race" }]);
  const t = store.getTask("T1")!;
  assert.deepEqual([t.status, t.leaseOwner, t.fence, t.runs, claimedEvents("T1")], ["QUEUED", null, 0, 0, 0]);
});

test("a prerequisite reverted before the decision is refused by the decision itself (the claim row's guard), not claimed with depsSatisfied hard-coded", () => {
  queued(store, { id: "dep#1", project: "p", maxRuns: 5 });
  queued(store, { id: "T1", project: "p", maxRuns: 5, priority: 5 });
  store.appendEvent({ taskId: "dep#1", type: dep.type, payload: dep.payload });
  let calls = 0;
  const dependsOn = (t: Task) => { if (t.id !== "T1") return []; if (++calls === 2) store.appendEvent({ taskId: "dep#1", type: "task.reverted", payload: { sha: "a1" } }); return ["dep#1"]; };
  const r = dispatchNext(makeDeps(store, { dependsOn }), "w1");
  assert.notEqual(r.claimed?.task.id, "T1");
  assert.deepEqual([store.getTask("T1")!.status, claimedEvents("T1")], ["QUEUED", 0]);
});

test("the circuit breaker opens between the snapshot and the claim: the claim asks the hook again inside its transaction, no claim, no event, no cost", () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  makeRunning(store, "B1", "p");
  let asked = 0;
  const mayDispatch = (t: Task) => {
    asked += 1;
    if (asked === 1) { step(store, "B1", "blocked"); return { allow: true as const }; } // the dispatcher saw it closed; then it opens
    return breakerGate(projectBreaker(store, t.project, 1));
  };
  assert.equal(projectBreaker(store, "p", 1).status, "closed", "closed before");
  const r = dispatchNext(makeDeps(store, { mayDispatch }), "w1");
  assert.equal(asked, 2);
  assert.equal(r.claimed, null);
  assert.equal(r.skipped[0]!.reason, "lost-race");
  assert.deepEqual([store.getTask("T1")!.status, store.getTask("T1")!.leaseOwner, claimedEvents("T1")], ["QUEUED", null, 0]);
});

test("clock stepped BACK an hour while a lease is held: still live, not reaped, not handed to anyone, the holder's writes pass", () => {
  makeRunning(store, "T1");
  const d = makeDeps(store);
  const c = dispatchNext(d, "w1").claimed!;
  clock.advance(-3_600_000);
  assert.deepEqual(reapExpired(d), []);
  assert.equal(dispatchNext(d, "w2").claimed, null);
  withFence(store, "T1", c.fence, () => store.appendEvent({ taskId: "T1", type: "agent.note" }));
  assert.equal(store.getTask("T1")!.leaseOwner, "w1");
});

test("clock stepped FORWARD a day while a lease is held: the lease is over, the crash row is taken once, the old token writes nothing, the next claim has the next token", () => {
  makeRunning(store, "T1");
  const d = makeDeps(store);
  const c = dispatchNext(d, "w1").claimed!;
  clock.advance(86_400_000);
  assert.throws(() => withFence(store, "T1", c.fence, () => store.appendEvent({ taskId: "T1", type: "late" })), /lease/);
  assert.deepEqual(reapExpired(d), ["T1"]);
  assert.deepEqual(reapExpired(d), []);
  assert.equal(store.getTask("T1")!.infra, 1);
  clock.advance(300_000);
  assert.equal(dispatchNext(d, "w2").claimed!.fence, c.fence + 2);
});
