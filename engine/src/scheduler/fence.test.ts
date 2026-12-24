import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import { Store, StoreError, releaseLease, renewLease, withFence } from "../store/index.ts";
import { reserveWithBudget } from "../budget/gate.ts";
import { resolveLimits } from "../contract/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
import { LEASE_MS, LIMITS, makeDeps, makeRunning, manualClock, tempDb } from "./testkit.ts";

const db = tempDb("fence");
after(() => db.cleanup());
let n = 0;
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  store = Store.open(`${db.dir}/f-${n++}.sqlite`, { clock: clock.now });
});

const lost = (e: unknown): boolean => e instanceof StoreError && e.code === "LEASE_LOST";

/** Worker A claims, stalls past its lease, is reaped; worker B claims. Returns both tokens. */
function takeOver(): { a: number; b: number } {
  makeRunning(store, "T1");
  const d = makeDeps(store, clock.now);
  const a = dispatchNext(d, "A").claimed!.fence;
  clock.advance(LEASE_MS + 1);
  reapExpired(d);
  clock.advance(300_000);
  const b = dispatchNext(d, "B").claimed!.fence;
  return { a, b };
}

const reserve = (role: string) => {
  const r = reserveWithBudget({ store, limits: resolveLimits({}), project: "p", taskId: "T1", role, now: new Date("2026-12-24T09:00:00Z"), activeSwitch: () => undefined });
  assert.ok(r.allowed);
  return r.run;
};

test("the current holder writes events, runs and a state transition under its token", () => {
  makeRunning(store, "T1");
  const d = makeDeps(store, clock.now);
  const { fence } = dispatchNext(d, "A").claimed!;
  withFence(store, "T1", fence, () => {
    store.appendEvent({ taskId: "T1", type: "agent.note", payload: 1 });
    reserve("implementer");
  });
  assert.equal(store.listEvents("T1").filter((e) => e.type === "agent.note").length, 1);
  const t = store.getTask("T1")!;
  const dec = decide(taskView(t), { name: "done" }, baseContext(LIMITS, (t) => t));
  assert.equal(dec.kind, "transition");
  if (dec.kind === "transition") withFence(store, "T1", fence, () => applyTransition(store, "T1", taskView(t), dec));
  assert.equal(store.getTask("T1")!.status, "VERIFYING");
});

test("the old worker wakes up after its lease was taken over: every write for the task is refused and nothing is stored", () => {
  const { a, b } = takeOver();
  assert.equal(b, a + 2);
  const before = JSON.stringify([store.getTask("T1"), store.listEvents("T1"), store.listRuns("T1")]);
  const t = store.getTask("T1")!;
  const dec = decide(taskView(t), { name: "done" }, baseContext(LIMITS, (t) => t));
  assert.equal(dec.kind, "transition");
  const writes: Array<[string, () => unknown]> = [
    ["event", () => store.appendEvent({ taskId: "T1", type: "agent.note" })],
    ["run", () => reserve("implementer")],
    ["transition", () => dec.kind === "transition" && applyTransition(store, "T1", taskView(t), dec)],
    ["handoff", () => store.recordHandoff({ taskId: "T1", number: 1, runId: 1, path: "h", checksum: "c" })],
  ];
  for (const [name, w] of writes) {
    assert.throws(() => withFence(store, "T1", a, w), lost, name);
  }
  assert.equal(JSON.stringify([store.getTask("T1"), store.listEvents("T1"), store.listRuns("T1")]), before);
  assert.throws(() => renewLease(store, "T1", a, new Date(clock.ms() + LEASE_MS).toISOString()), lost);
  assert.equal(releaseLease(store, "T1", a), false);
  assert.equal(store.getTask("T1")!.leaseOwner, "B", "the old holder's release did not touch the new lease");
  // and the new holder still writes
  withFence(store, "T1", b, () => store.appendEvent({ taskId: "T1", type: "agent.note" }));
});

test("a lease that ran out but was not yet reaped also refuses writes (no waiting for a reaper)", () => {
  makeRunning(store, "T1");
  const { fence } = dispatchNext(makeDeps(store, clock.now), "A").claimed!;
  clock.advance(LEASE_MS + 1);
  assert.throws(() => withFence(store, "T1", fence, () => store.appendEvent({ taskId: "T1", type: "x" })), lost);
});

test("check and writes are one transaction: a failing write rolls back the writes before it", () => {
  makeRunning(store, "T1");
  const { fence } = dispatchNext(makeDeps(store, clock.now), "A").claimed!;
  assert.throws(() => withFence(store, "T1", fence, () => {
    store.appendEvent({ taskId: "T1", type: "first" });
    reserve("r");
    throw new Error("boom");
  }), /boom/);
  assert.equal(store.listEvents("T1").filter((e) => e.type === "first").length, 0);
  assert.equal(store.listRuns("T1").length, 0);
  // the transaction is closed: the store is usable
  store.appendEvent({ taskId: "T1", type: "after" });
});

test("a token of another task does not fence this one", () => {
  makeRunning(store, "T1");
  makeRunning(store, "T2");
  const d = makeDeps(store, clock.now);
  const c1 = dispatchNext(d, "A").claimed!;
  assert.equal(c1.task.id, "T1");
  assert.throws(() => withFence(store, "T2", c1.fence, () => store.appendEvent({ taskId: "T2", type: "x" })), lost);
});
