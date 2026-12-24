import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Store, listTasks, withFence } from "../store/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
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
