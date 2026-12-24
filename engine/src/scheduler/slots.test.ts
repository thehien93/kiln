import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { DEFAULT_LOCK_TTL_MS, Store, StoreError, listQuarantine, saveQuarantine } from "../store/index.ts";
import { SlotDestroyError, createSlotPool, type Slot, type SlotInfo } from "../workspace/index.ts";
import { dispatchNext } from "./claim.ts";
import { DESTROY_TIMEOUT_MS, SlotCleanupAborted, createManagedPool, lockProjectSlots, releaseLeft, removeLeftoverSlots, slotAvailability, startupSlots, unlockProjectSlots } from "./slots.ts";
import { bounded, makeDeps, makeRunning, manualClock, queued, step, tempDb } from "./testkit.ts";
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
  const lock = lockProjectSlots(store, "p");
  const res = await removeLeftoverSlots({
    store, projectId: "p", lock, now: clock.now,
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
  const again = await removeLeftoverSlots({ store, projectId: "p", lock, live: new Set(), list: async () => [info("s1")], destroy: async () => { throw new Error("must not run"); }, report: () => { throw new Error("must not run"); } });
  assert.deepEqual(again.known, ["s1"]);
});

test("start: a failing report does not hide the quarantine (stored first, error raised)", async () => {
  await assert.rejects(removeLeftoverSlots({
    store, projectId: "p", lock: lockProjectSlots(store, "p"), live: new Set(), list: async () => [info("s0")], destroy: async () => { throw new Error("busy"); }, report: () => { throw new Error("pager down"); },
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
  const d = makeDeps(store, { slotAvailable: slotAvailability(a.p) });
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
  const fullPool = { acquire: async () => ({ kind: "full" as const, size: 1, quarantined: 0 }), release: async () => "none" as const, holders: () => [] as string[], held: () => new Map(), removeIfIdle: async () => "unknown" as const, quarantined: () => [], retryQuarantined: async () => true, size: 1 };
  const p = runWorkers({
    deps: makeDeps(store), workerPrefix: "w", concurrency: 1, signal: ctl.signal, nowMs: clock.ms, every: () => () => {},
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

test("two engines on one project: the second cannot get the slot lock, so it cannot destroy the first one's slots", async () => {
  const other = Store.open(path, { clock: clock.now });
  const mine = lockProjectSlots(store, "p");
  assert.throws(() => lockProjectSlots(other, "p"), (e) => e instanceof StoreError && e.code === "LOCK_HELD");
  assert.ok(lockProjectSlots(other, "another-project"));
  // a proof that lockProjectSlots did not make, or one for another project, is refused before docker is asked anything
  const deps = { store: other, projectId: "p", live: new Set<string>(), report: () => {}, bin: "/nonexistent/docker" };
  await assert.rejects(startupSlots({ ...deps, lock: { projectId: "p", lock: mine.lock } }), TypeError);
  await assert.rejects(startupSlots({ ...deps, lock: lockProjectSlots(other, "q") }), TypeError);
  unlockProjectSlots(store, mine);
  assert.ok(lockProjectSlots(other, "p"));
  other.close();
});

test("startupSlots with a lock that another engine has since taken over fails with LOCK_LOST and removes nothing", async () => {
  const mine = lockProjectSlots(store, "p");
  store.transaction((db) => db.exec("UPDATE locks SET token = token + 1 WHERE task_id = 'slots:p'"));
  await assert.rejects(startupSlots({ store, projectId: "p", lock: mine, live: new Set(), report: () => {}, bin: "/nonexistent/docker" }), (e) => e instanceof StoreError && e.code === "LOCK_LOST");
});

test("a quarantined slot is not an available slot: only the count of free slots decides", async () => {
  const a = pool({ failDestroy: new Set(["s0"]), size: 1 });
  const avail = slotAvailability(a.p);
  assert.equal(avail({ id: "T9" }), true);
  await a.p.acquire("T1");
  assert.equal(await a.p.release("T1"), "quarantined");
  assert.deepEqual([a.p.holders(), a.p.quarantined().length], [[], 1]);
  assert.equal(avail({ id: "T9" }), false, "size 1, no holder, one quarantined: nothing is free");
});

test("a stored quarantine row outside the pool's numbers is ignored; one inside keeps its number", () => {
  saveQuarantine(store, { projectId: "p", slotId: "s1", slotIndex: 1, taskId: "T", leftover: [], error: "e", at: "x" });
  saveQuarantine(store, { projectId: "p", slotId: "s5", slotIndex: 5, taskId: "T", leftover: [], error: "e", at: "x" });
  const a = pool({ size: 2 });
  assert.deepEqual(a.p.quarantined().map((q) => q.slotId), ["s1"]);
  const neg = createSlotPool({ projectId: "p", size: 2, slot: SLOT_OPTS, report: () => {}, create: async (o) => fakeSlot(o.slotId), initialQuarantine: [{ projectId: "p", slotId: "s-1", slotIndex: -1, taskId: "T", leftover: [], error: "e", at: "x" }] });
  assert.deepEqual(neg.quarantined(), []);
});

test("MERGE_QUEUED and LEARNING hold a slot: the sweep leaves them alone, and releases them once they are DONE", async () => {
  const toMergeQueue = ["done", "verify-pass", "accept", "auto-merge-allowed"];
  makeRunning(store, "TM");
  for (const e of toMergeQueue) step(store, "TM", e);
  assert.equal(store.getTask("TM")!.status, "MERGE_QUEUED");
  makeRunning(store, "TL");
  for (const e of [...toMergeQueue, "merge-done", "learning-start"]) step(store, "TL", e);
  assert.equal(store.getTask("TL")!.status, "LEARNING");
  const a = pool({});
  await a.p.acquire("TM");
  await a.p.acquire("TL");
  await releaseLeft({ store, pool: a.p, alert: () => {} });
  assert.deepEqual(a.p.holders().sort(), ["TL", "TM"]);
  step(store, "TL", "reflect-finished");
  await releaseLeft({ store, pool: a.p, alert: () => {} });
  assert.deepEqual(a.p.holders(), ["TM"]);
});

const noReport = () => {};

test("the lock is renewed before EACH destroy: when it is lost after the first, nothing more is destroyed and the error says how many are left", async () => {
  const lock = lockProjectSlots(store, "p");
  const gone: string[] = [];
  const err = await removeLeftoverSlots({
    store, projectId: "p", lock, live: new Set(), report: noReport,
    list: async () => [info("s0"), info("s1"), info("s2")],
    destroy: async (_p, id) => { gone.push(id); store.transaction((db) => { db.exec("UPDATE locks SET token = token + 1 WHERE task_id = 'slots:p'"); }); },
  }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SlotCleanupAborted, String(err));
  assert.deepEqual([gone, err.left, err.destroyed], [["s0"], 2, ["s0"]]);
  assert.ok((err.cause as StoreError).code === "LOCK_LOST");
});

test("one destroy that never returns is cut off after destroyTimeoutMs: that slot is quarantined as failed, the next one is still handled", async () => {
  const lock = lockProjectSlots(store, "p");
  const gone: string[] = [];
  const res = await bounded(removeLeftoverSlots({
    store, projectId: "p", lock, live: new Set(), report: noReport, destroyTimeoutMs: 20,
    list: async () => [info("s0"), info("s1")],
    destroy: (_p, id) => (id === "s0" ? new Promise<void>(() => {}) : (gone.push(id), Promise.resolve())),
  }), "cleanup with a destroy that never answers", 2000);
  assert.deepEqual([res.destroyed, res.quarantined.map((q) => q.slotId), gone], [["s1"], ["s0"], ["s1"]]);
  assert.match(res.quarantined[0]!.error, /timed out after 20 ms/);
});

test("pinned: one destroy's limit is shorter than the lock's life, and a store whose lock lives less is refused", async () => {
  assert.ok(DESTROY_TIMEOUT_MS < DEFAULT_LOCK_TTL_MS);
  const short = Store.open(`${db.dir}/short.sqlite`, { clock: clock.now, lockTtlMs: DESTROY_TIMEOUT_MS });
  const lock = lockProjectSlots(short, "p");
  await assert.rejects(removeLeftoverSlots({ store: short, projectId: "p", lock, live: new Set(), report: noReport, list: async () => [], destroy: async () => {} }), RangeError);
  short.close();
});

test("removeLeftoverSlots takes only a proof that lockProjectSlots made, for that project", async () => {
  const mine = lockProjectSlots(store, "p");
  const base = { store, projectId: "p", live: new Set<string>(), report: noReport, list: async () => [], destroy: async () => {} };
  await assert.rejects(removeLeftoverSlots({ ...base, lock: { projectId: "p", lock: mine.lock } }), TypeError);
  await assert.rejects(removeLeftoverSlots({ ...base, projectId: "q", lock: mine }), TypeError);
});
