import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Store, StoreError, listQuarantine } from "../store/index.ts";
import { SlotDestroyError, type Slot, type SlotInfo } from "../workspace/index.ts";
import { dispatchNext } from "./claim.ts";
import { createManagedPool, lockProjectSlots, releaseLeft, removeLeftoverSlots, slotAvailability } from "./slots.ts";
import { makeDeps, makeRunning, manualClock, queued, step, tempDb } from "./testkit.ts";
import { runWorkers } from "./worker.ts";

const db = tempDb("slots");
after(() => db.cleanup());
let n = 0;
let path = "";
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  path = `${db.dir}/s-${n++}.sqlite`;
  store = Store.open(path, { clock: clock.now });
});

const info = (slotId: string, projectId = "p"): SlotInfo => ({ projectId, slotId, containers: [], networks: [], volumes: [] });
const fakeSlot = (slotId: string): Slot => ({ slotId }) as unknown as Slot;
const SLOT_OPTS = { image: "x" } as never;

function pool(over: { failDestroy?: Set<string>; report?: (q: unknown) => void; size?: number } = {}, s = store) {
  const destroyed: string[] = [];
  const reports: unknown[] = [];
  const p = createManagedPool({
    store: s, projectId: "p", size: over.size ?? 3, slot: SLOT_OPTS, now: clock.now,
    create: async (o) => fakeSlot(o.slotId),
    destroy: async (_p, slotId) => {
      if (over.failDestroy?.has(slotId)) throw new SlotDestroyError(["container c1"]);
      destroyed.push(slotId);
    },
    report: (q) => { reports.push(q); over.report?.(q); },
  });
  return { p, destroyed, reports };
}

test("start: leftover slots with no live holder are destroyed; one that cannot be removed is quarantined, stored and reported", async () => {
  const reported: string[] = [];
  const gone: string[] = [];
  const res = await removeLeftoverSlots({
    store, projectId: "p", now: clock.now,
    list: async () => [info("s0"), info("s1"), info("s2"), info("other", "p"), info("s0", "q")],
    destroy: async (_p, id) => { if (id === "s1") throw new SlotDestroyError(["network n1"]); gone.push(id); },
    report: (q) => { reported.push(q.slotId); },
    live: new Set(["p/s2"]),
  });
  assert.deepEqual(gone, ["s0"]);
  assert.deepEqual([res.destroyed, res.quarantined.map((q) => q.slotId), res.foreign], [["s0"], ["s1"], ["other"]]);
  assert.deepEqual(reported, ["s1"]);
  assert.deepEqual(listQuarantine(store, "p").map((q) => [q.slotId, q.slotIndex, q.leftover]), [["s1", 1, ["network n1"]]]);
  // a second start does not try the stored one again
  const again = await removeLeftoverSlots({ store, projectId: "p", list: async () => [info("s1")], destroy: async () => { throw new Error("must not run"); }, report: () => { throw new Error("must not run"); } });
  assert.deepEqual(again.known, ["s1"]);
});

test("start: a failing report does not hide the quarantine (stored first, error raised)", async () => {
  await assert.rejects(removeLeftoverSlots({
    store, projectId: "p", list: async () => [info("s0")], destroy: async () => { throw new Error("busy"); }, report: () => { throw new Error("pager down"); },
  }), AggregateError);
  assert.equal(listQuarantine(store, "p").length, 1);
});

test("the quarantine list survives a restart: the number is not handed out again", async () => {
  const a = pool({ failDestroy: new Set(["s0"]), size: 2 });
  assert.equal((await a.p.acquire("T1")).kind, "acquired");
  assert.equal(await a.p.release("T1"), "quarantined");
  store.close();
  const reopened = Store.open(path, { clock: clock.now });
  const b = pool({ size: 2 }, reopened);
  assert.deepEqual(b.p.quarantined().map((q) => q.slotId), ["s0"]);
  const got = await b.p.acquire("T2");
  assert.equal(got.kind === "acquired" && got.slot.slotId, "s1");
  assert.deepEqual(await b.p.acquire("T3"), { kind: "full", size: 2, quarantined: 1 });
  // a person clears it: the stored row goes
  assert.equal(await b.p.retryQuarantined("s0"), true);
  assert.deepEqual(listQuarantine(reopened, "p"), []);
  reopened.close();
});

test("report is wired, and a failing report does not hide the quarantine", async () => {
  const a = pool({ failDestroy: new Set(["s0"]), report: () => { throw new Error("pager down"); } });
  await a.p.acquire("T1");
  await assert.rejects(a.p.release("T1"), /pager down/);
  assert.equal(a.p.quarantined().length, 1);
  assert.equal(listQuarantine(store, "p").length, 1);
});

test("a task that left the slot states is released; a quarantined release is an alert, not a success", async () => {
  makeRunning(store, "T1");
  makeRunning(store, "T2");
  const a = pool({ failDestroy: new Set(["s1"]) });
  await a.p.acquire("T1"); // s0
  await a.p.acquire("T2"); // s1
  const alerts: unknown[] = [];
  await releaseLeft({ store, pool: a.p, alert: (x) => { alerts.push(x); } });
  assert.deepEqual([a.destroyed, alerts], [[], []], "both still RUNNING: nothing released");
  step(store, "T1", "blocked");
  step(store, "T2", "blocked");
  await releaseLeft({ store, pool: a.p, alert: (x) => { alerts.push(x); } });
  assert.deepEqual(a.destroyed, ["s0"]);
  assert.deepEqual(alerts, [{ kind: "slot-quarantined", taskId: "T2" }]);
  assert.deepEqual(a.p.holders(), []);
});

test("a full pool makes the task wait: it is not claimed and no counter moves; a freed slot lets it go", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  queued(store, { id: "T2", project: "p", maxRuns: 5 });
  const a = pool({ size: 1 });
  const d = makeDeps(store, clock.now, { slotAvailable: slotAvailability(a.p, 1) });
  const first = dispatchNext(d, "w1").claimed!;
  await a.p.acquire(first.task.id);
  const second = dispatchNext(d, "w2");
  assert.equal(second.claimed, null);
  assert.deepEqual(second.skipped, [{ taskId: "T2", reason: "slots-full" }]);
  const t2 = store.getTask("T2")!;
  assert.deepEqual([t2.status, t2.infra, t2.attempts], ["QUEUED", 0, 0]);
  await a.p.release(first.task.id);
  assert.equal(dispatchNext(d, "w2").claimed?.task.id, "T2");
});

test("a pool that turns out full after the claim: the worker gives the lease back, runTask is not called, nothing is charged", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  let calls = 0;
  const fullPool = { acquire: async () => ({ kind: "full" as const, size: 1, quarantined: 0 }), release: async () => "none" as const, holders: () => [] as string[], quarantined: () => [], retryQuarantined: async () => true };
  const p = runWorkers({
    deps: makeDeps(store, clock.now), workerPrefix: "w", concurrency: 1, signal: ctl.signal, nowMs: clock.ms, every: () => () => {},
    sleep: (_ms, signal) => new Promise((r) => signal.addEventListener("abort", () => r(), { once: true })),
    slots: { pool: fullPool, alert: () => {} }, onError: (e) => { throw e; },
    runTask: async () => { calls++; },
  });
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  ctl.abort();
  await p;
  const t = store.getTask("T1")!;
  assert.equal(calls, 0);
  assert.deepEqual([t.infra, t.attempts, t.leaseOwner], [0, 0, null]);
});

test("two engines on one project: the second cannot take the slot lock until the first lets go", () => {
  const other = Store.open(path, { clock: clock.now });
  const mine = lockProjectSlots(store, "p");
  assert.throws(() => lockProjectSlots(other, "p"), (e) => e instanceof StoreError && e.code === "LOCK_HELD");
  lockProjectSlots(other, "another-project").taskId;
  store.releaseTaskLock(mine);
  assert.ok(lockProjectSlots(other, "p"));
  other.close();
});
