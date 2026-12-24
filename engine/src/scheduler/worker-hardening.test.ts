import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { reserveWithBudget } from "../budget/index.ts";
import { resolveLimits } from "../contract/index.ts";
import { applyTransition, baseContext, decide, taskView, type DecideContext } from "../state/index.ts";
import { Store } from "../store/index.ts";
import { createSlotPool, type Slot, type SlotPool } from "../workspace/index.ts";
import { dispatchNext, reapExpired } from "./claim.ts";
import { createManagedPool } from "./slots.ts";
import { LEASE_MS, LIMITS, makeDeps, makeRunning, manualClock, queued, step, tempDb } from "./testkit.ts";
import { SLOT_WAIT_MS, runWorkers, type RunContext, type WorkerOptions } from "./worker.ts";

const db = tempDb("hard");
after(() => db.cleanup());
let n = 0;
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  store = Store.open(`${db.dir}/h-${n++}.sqlite`, { clock: clock.now });
});

const tick = () => new Promise<void>((r) => setImmediate(r));
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 3000 && !cond(); i++) await tick();
  assert.ok(cond(), "condition not reached");
}
const parked = (_ms: number, signal: AbortSignal): Promise<void> => new Promise((res) => { if (signal.aborted) res(); else signal.addEventListener("abort", () => res(), { once: true }); });
const claimedEvents = (id: string) => store.listEvents(id).filter((e) => e.type === "task.claimed").length;
const fakeSlot = (slotId: string): Slot => ({ slotId }) as unknown as Slot;

function base(over: Partial<WorkerOptions> & Pick<WorkerOptions, "signal">): WorkerOptions {
  return { deps: makeDeps(store), workerPrefix: "w", concurrency: 1, sleep: parked, every: () => () => {}, nowMs: clock.ms, onError: (e) => { throw e; }, runTask: async () => {}, ...over };
}

/** A sleep that returns at once and does not move time; after `n` calls it stops the workers. */
function countedSleep(n: number, ctl: AbortController): { sleep: WorkerOptions["sleep"]; count: () => number } {
  let c = 0;
  return { sleep: async () => { if (++c >= n) ctl.abort(); await tick(); }, count: () => c };
}

/** Every wait in these tests is bounded: a broken worker ends in a failed assertion within seconds, never in a spin or a hang. */
async function bounded<T>(p: Promise<T>, what: string, ms = 3000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new assert.AssertionError({ message: `${what}: still running after ${ms} ms` })), ms); });
  try { return await Promise.race([p, t]); } finally { clearTimeout(timer); }
}

/** A pool that is always full; after `cap` acquire calls it stops the workers, so a worker that does not wait ends the test by itself. */
const fullFakePool = (size: number, onCall: () => void = () => {}): SlotPool => ({
  acquire: async () => { onCall(); return { kind: "full", size, quarantined: 0 }; }, release: async () => "none", holders: () => [], held: () => new Map(), removeIfIdle: async () => "unknown", quarantined: () => [], retryQuarantined: async () => true, size,
});

test("a pool that is full after the claim: over 300 polls the task is claimed once and waits (stored), nothing is charged", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  const s = countedSleep(300, ctl);
  let acquires = 0;
  const pool = fullFakePool(3, () => { if (++acquires >= 40) ctl.abort(); });
  await bounded(runWorkers(base({ signal: ctl.signal, sleep: s.sleep, slots: { pool, alert: () => {} } })), "workers");
  assert.equal(acquires, 1, "the task asked for a slot once and then waited");
  assert.equal(s.count(), 300);
  const t = store.getTask("T1")!;
  assert.equal(claimedEvents("T1"), 1);
  assert.deepEqual([t.infra, t.attempts, t.leaseOwner, t.notBefore], [0, 0, null, new Date(clock.ms() + SLOT_WAIT_MS).toISOString()]);
});

test("a pool that really is full: over 300 polls the task is never claimed (the dispatcher asks the pool)", async () => {
  makeRunning(store, "OTHER");
  assert.ok(dispatchNext(makeDeps(store), "elsewhere").claimed, "OTHER runs somewhere else and holds the only slot");
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const pool = createManagedPool({ store, projectId: "p", size: 1, slot: { image: "x" } as never, report: () => {}, create: async (o) => fakeSlot(o.slotId), destroy: async () => {} });
  await pool.acquire("OTHER");
  const ctl = new AbortController();
  const s = countedSleep(300, ctl);
  await bounded(runWorkers(base({ signal: ctl.signal, sleep: s.sleep, slots: { pool, alert: () => {} } })), "workers");
  assert.equal(claimedEvents("T1"), 0);
  assert.equal(store.getTask("T1")!.status, "QUEUED");
});

/** A runner that does `act` once, and on its second call waits for the shutdown; returns the task as it was left. */
async function afterOneRun(taskSetup: () => void, act: (c: RunContext) => void): Promise<{ infra: number; leaseOwner: string | null; calls: number }> {
  taskSetup();
  const ctl = new AbortController();
  let calls = 0;
  const p = runWorkers(base({
    signal: ctl.signal,
    runTask: async (c) => {
      calls++;
      if (calls === 1) { act(c); return; }
      await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true }));
    },
  }));
  await until(() => calls === 2);
  const t = store.getTask("T1")!;
  const left = { infra: t.infra, leaseOwner: t.leaseOwner as string | null, calls };
  ctl.abort();
  await bounded(p, "workers");
  return left;
}

const ctxWith = (o: Partial<DecideContext>) => ({ ...baseContext(LIMITS, (x) => x), ...o });
const apply = (c: RunContext, event: string, o: Partial<DecideContext> = {}): void => {
  c.write(() => {
    const t = store.getTask("T1")!;
    const d = decide(taskView(t), { name: event }, ctxWith(o));
    if (d.kind !== "transition") throw new Error(d.message);
    applyTransition(store, "T1", taskView(t), d);
  });
};
const reserve = (c: RunContext): void => {
  c.write(() => { assert.ok(reserveWithBudget({ store, limits: resolveLimits({ limits: { run_budget_usd: 3, task_budget_usd: 50, daily_budget_usd: 100 } }), project: "p", taskId: "T1", role: "implement", now: clock.now(), activeSwitch: () => undefined }).allowed); });
};

// Each of these changes exactly one thing the no-progress check compares: if the check ignored it, the run would count as a crash.
test("progress that only reserves a run is progress: no crash row (runs)", async () => {
  const r = await afterOneRun(() => makeRunning(store, "T1"), reserve);
  assert.deepEqual([r.infra, r.leaseOwner !== null], [0, true], "released after the first run, claimed again for the second, no infra charge");
});

test("progress that only counts an infra retry is progress: exactly that one infra, not a second one from a crash row (infra)", async () => {
  const r = await afterOneRun(() => makeRunning(store, "T1"), (c) => apply(c, "setup-fail-infra"));
  assert.equal(r.infra, 1);
});

test("progress that only counts an attempt is progress: no infra charge (attempts)", async () => {
  const r = await afterOneRun(() => makeRunning(store, "T1"), (c) => apply(c, "partial", { newStepsDone: false }));
  assert.equal(r.infra, 0);
  assert.equal(store.getTask("T1")!.attempts, 1);
});

test("progress that only changes the stage (plan to implement) is progress: no infra charge (stage)", async () => {
  const setup = () => {
    queued(store, { id: "T1", project: "p", maxRuns: 10 });
    step(store, "T1", "claim", { depsSatisfied: true });
    step(store, "T1", "setup-ok", { skipsPlan: false });
    assert.equal(store.getTask("T1")!.stage, "plan");
  };
  const r = await afterOneRun(setup, (c) => apply(c, "contract-agreed"));
  assert.equal(r.infra, 0);
  assert.equal(store.getTask("T1")!.stage, "implement");
});

test("a runner that changes nothing is a crash: infra 1 after its first return (control for the four above)", async () => {
  // second call is held back by the backoff; check the state after the first return
  makeRunning(store, "T1");
  const ctl = new AbortController();
  let calls = 0;
  const p = runWorkers(base({ signal: ctl.signal, runTask: async () => { calls++; } }));
  await until(() => calls === 1 && store.getTask("T1")!.infra === 1);
  ctl.abort();
  await bounded(p, "workers");
  assert.equal(store.getTask("T1")!.infra, 1);
  assert.ok(store.getTask("T1")!.notBefore !== null);
});

test("lease length must be longer than stall + heartbeat + stall check: equal is refused, one more is accepted", async () => {
  const sum = 300_000 + 60_000 + 10_000;
  const pre = new AbortController();
  pre.abort();
  const run = (leaseMs: number, extra: Partial<WorkerOptions> = {}) => runWorkers(base({ signal: pre.signal, deps: makeDeps(store, { leaseMs }), ...extra }));
  await assert.rejects(run(sum), RangeError);
  await run(sum + 1);
  await assert.rejects(run(sum - 1), RangeError);
  // the stall check period counts too
  await assert.rejects(run(367_000, { stallCheckMs: 7_000 }), RangeError);
  await run(367_001, { stallCheckMs: 7_000 });
});

test("a runner that ignores the abort after its lease is lost loses its slot, so paid work stops; the worker moves on", async () => {
  makeRunning(store, "T1");
  const released: string[] = [];
  const held = new Set<string>();
  const pool: SlotPool = {
    ...createSlotPool({ projectId: "p", size: 2, slot: { image: "x" } as never, report: () => {}, create: async (o) => fakeSlot(o.slotId), destroy: async () => {} }),
    release: async (id) => { released.push(id); held.delete(id); return "released"; },
  };
  const errors: string[] = [];
  const ctl = new AbortController();
  let c1: RunContext | undefined;
  let gate: () => void = () => {};
  const p = runWorkers(base({
    signal: ctl.signal, slots: { pool, alert: () => {} }, abortGraceMs: 12_345, onError: (e) => errors.push((e as Error).message),
    sleep: (ms, signal) => (ms === 12_345 ? tick() : parked(ms, signal)),
    runTask: async (c) => { c1 = c; await new Promise<void>((r) => { gate = r; }); /* never looks at c.signal */ },
  }));
  await until(() => c1 !== undefined);
  clock.advance(LEASE_MS + 1);
  const other = makeDeps(store);
  reapExpired(other);
  clock.advance(300_000);
  assert.ok(dispatchNext(other, "other-process").claimed);
  clock.advance(60_000);
  c1!.event(); // the heartbeat finds the lease gone and aborts the run
  await until(() => released.includes("T1"));
  assert.ok(errors.some((m) => /ignored the abort/.test(m)), errors.join(" | "));
  await until(() => !c1!.signal.aborted || true);
  ctl.abort();
  await bounded(p, "workers (the runner never returns)"); // resolves although the runner never returned
  gate();
  assert.equal(store.getTask("T1")!.leaseOwner, "other-process", "the new holder is not touched");
});

function stuckRunner(): { runTask: WorkerOptions["runTask"]; started: () => RunContext | undefined } {
  let ctx: RunContext | undefined;
  return { runTask: async (c) => { ctx = c; await new Promise<void>(() => {}); }, started: () => ctx };
}
const graceSleep = (ms: number, signal: AbortSignal): Promise<void> => (ms === 12_345 ? tick() : parked(ms, signal));

test("shutdown: a runner that ignores it loses its slot after the grace, so runWorkers ends", async () => {
  makeRunning(store, "T1");
  const released: string[] = [];
  const pool: SlotPool = { ...fullFakePool(2), acquire: async () => ({ kind: "acquired", slot: fakeSlot("s0") }), release: async (id) => { released.push(id); return "released"; } };
  const errors: string[] = [];
  const ctl = new AbortController();
  const r = stuckRunner();
  const p = runWorkers(base({ signal: ctl.signal, slots: { pool, alert: () => {} }, abortGraceMs: 12_345, sleep: graceSleep, runTask: r.runTask, onError: (e) => errors.push((e as Error).message) }));
  await until(() => r.started() !== undefined);
  ctl.abort();
  await bounded(p, "runWorkers after shutdown");
  assert.deepEqual(released, ["T1"]);
  assert.ok(errors.some((m) => /ignored the abort/.test(m)));
});

test("shutdown without a pool: a runner that ignores it is reported and not waited for, so runWorkers ends", async () => {
  makeRunning(store, "T1");
  const errors: string[] = [];
  const ctl = new AbortController();
  const r = stuckRunner();
  const p = runWorkers(base({ signal: ctl.signal, abortGraceMs: 12_345, sleep: graceSleep, runTask: r.runTask, onError: (e) => errors.push((e as Error).message) }));
  await until(() => r.started() !== undefined);
  ctl.abort();
  await bounded(p, "runWorkers after shutdown");
  assert.ok(errors.some((m) => /ignored the shutdown/.test(m)));
});

/** A runner that never returns, counted; `every` lets the test run the stall watch by hand. */
function stuckCounting(): { runTask: WorkerOptions["runTask"]; calls: () => number; first: () => RunContext | undefined } {
  let n = 0;
  let first: RunContext | undefined;
  return { runTask: async (c) => { n++; first ??= c; await new Promise<void>(() => {}); }, calls: () => n, first: () => first };
}

async function noSecondRunner(cause: "lease" | "stall"): Promise<void> {
  makeRunning(store, "T1");
  const ctl = new AbortController();
  const r = stuckCounting();
  let watch: () => void = () => {};
  let ended = false;
  const p = runWorkers(base({
    signal: ctl.signal, abortGraceMs: 12_345, sleep: graceSleep, runTask: r.runTask, onError: () => {},
    every: (_ms, fn) => { watch = fn; return () => {}; },
  })).then(() => { ended = true; });
  await until(() => r.calls() === 1);
  if (cause === "lease") {
    clock.advance(LEASE_MS + 1);
    reapExpired(makeDeps(store));
    clock.advance(300_000);
    r.first()!.event();
  } else {
    clock.advance(300_001);
    watch();
  }
  await until(() => r.first()!.signal.aborted);
  clock.advance(3_600_000); // far past every backoff: the task could be claimed again
  for (let i = 0; i < 60; i++) await tick();
  assert.deepEqual([r.calls(), ended], [1, false], "no second runner on the task while the first is alive, and the worker does not move on");
  void p;
}

test("a lost lease without a pool: the worker keeps waiting for the runner, no second runner starts on the task", () => noSecondRunner("lease"));
test("a stall without a pool: the worker keeps waiting for the runner, no second runner starts on the task", () => noSecondRunner("stall"));

test("a destroy that never answers does not hang the cleanup: it is cut off and the slot is reported left", async () => {
  const { lockProjectSlots, removeLeftoverSlots } = await import("./slots.ts");
  const lock = lockProjectSlots(store, "p");
  const res = await bounded(removeLeftoverSlots({
    store, projectId: "p", lock, live: new Set(), report: () => {}, destroyTimeoutMs: 50,
    list: async () => [{ projectId: "p", slotId: "s0" }] as never,
    destroy: () => new Promise<void>(() => {}),
  }), "cleanup with a destroy that never answers", 2000);
  assert.deepEqual([res.destroyed, res.quarantined.map((q) => q.slotId)], [[], ["s0"]]);
});
