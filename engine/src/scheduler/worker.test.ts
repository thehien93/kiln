import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { backoffMs } from "../recovery/index.ts";
import { Store, StoreError } from "../store/index.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import { queued, LEASE_MS, LIMITS, makeDeps, manualClock, tempDb } from "./testkit.ts";
import { runWorkers, type RunContext, type WorkerOptions } from "./worker.ts";

const db = tempDb("worker");
after(() => db.cleanup());
let n = 0;
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  store = Store.open(`${db.dir}/w-${n++}.sqlite`, { clock: clock.now });
});

const tick = () => new Promise<void>((r) => setImmediate(r));
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !cond(); i++) await tick();
  assert.ok(cond(), "condition not reached");
}

/** A sleep that waits for abort only: time never passes by itself, so tests do not depend on speed. */
const parkedSleep = (_ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((res) => { if (signal.aborted) res(); else signal.addEventListener("abort", () => res(), { once: true }); });

/** What a real runTask does when its step is over: the task leaves the active states (here BLOCKED, by the state machine). */
const finish = (c: RunContext): void => {
  c.write(() => {
    const t = store.getTask(c.task.id)!;
    const d = decide(taskView(t), { name: "deps-unsatisfied" }, baseContext(LIMITS, (t) => t));
    if (d.kind !== "transition") throw new Error(d.message);
    applyTransition(store, t.id, taskView(t), d);
  });
};

function opts(over: Partial<WorkerOptions> & Pick<WorkerOptions, "runTask" | "signal">): WorkerOptions {
  return {
    deps: makeDeps(store, clock.now), workerPrefix: "w", sleep: parkedSleep, every: () => () => {},
    nowMs: clock.ms, onError: (e) => { throw e; }, ...over,
  };
}

test("max_concurrency 3: with five tasks never more than three run at once, and all five finish", async () => {
  for (let i = 0; i < 5; i++) queued(store, { id: `T${i}`, project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  let running = 0;
  let peak = 0;
  const done: string[] = [];
  const gates = new Map<string, () => void>();
  const runTask = async (c: RunContext) => {
    running++; peak = Math.max(peak, running);
    await new Promise<void>((r) => gates.set(c.task.id, r));
    finish(c); running--; done.push(c.task.id);
  };
  const p = runWorkers(opts({ runTask, signal: ctl.signal }));
  await until(() => gates.size === 3);
  await tick(); await tick();
  assert.equal(gates.size, 3, "a fourth task started");
  gates.get("T0")!(); // one finishes: a worker frees up and starts the next
  await until(() => gates.size === 4);
  for (const g of gates.values()) g();
  await until(() => gates.size === 5);
  for (const g of gates.values()) g();
  await until(() => done.length === 5);
  assert.equal(peak, 3);
  ctl.abort();
  await p;
});

test("one worker's failure does not stop the others: the failing task takes the crash row, the rest finish", async () => {
  for (const id of ["bad", "g1", "g2"]) { queued(store, { id, project: "p", maxRuns: 5 }); }
  const ctl = new AbortController();
  const errors: string[] = [];
  const finished: string[] = [];
  const runTask = async (c: RunContext) => {
    if (c.task.id === "bad") throw new Error("agent exploded");
    finish(c);
    finished.push(c.task.id);
  };
  const p = runWorkers(opts({ runTask, signal: ctl.signal, onError: (e, i) => errors.push(`${i.taskId}: ${(e as Error).message}`) }));
  await until(() => finished.length === 2 && errors.length >= 1);
  ctl.abort();
  await p;
  assert.ok(errors.length >= 1 && errors.every((e) => e === "bad: agent exploded"), "the failing task is retried until the infra ceiling, every failure reported");
  assert.deepEqual(finished.sort(), ["g1", "g2"]);
  const bad = store.getTask("bad")!;
  assert.ok(bad.infra >= 1 && bad.infra === errors.length && bad.leaseOwner === null, JSON.stringify(bad));
  assert.equal(store.getTask("g1")!.leaseOwner, null, "a finished task's lease is released");
});

test("signal: running tasks are told to stop through ctx.signal, awaited, their leases released, and the loop resolves", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  let seen: AbortSignal | undefined;
  let sawAbort = false;
  const runTask = async (c: RunContext) => {
    seen = c.signal;
    await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true }));
    sawAbort = true;
    finish(c);
  };
  const p = runWorkers(opts({ runTask, signal: ctl.signal, concurrency: 2 }));
  await until(() => seen !== undefined);
  assert.equal(seen!.aborted, false);
  ctl.abort();
  await p;
  assert.equal(sawAbort, true);
  const t = store.getTask("T1")!;
  assert.deepEqual([t.leaseOwner, t.infra], [null, 0]);
});

test("a signal before start runs nothing", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  ctl.abort();
  let ran = false;
  await runWorkers(opts({ runTask: async () => { ran = true; }, signal: ctl.signal }));
  assert.equal(ran, false);
  assert.equal(store.getTask("T1")!.status, "QUEUED");
});

test("stall: no event for 5 minutes aborts the run, the task takes the crash row at once, and it is run again", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  let watch: (() => void) | undefined;
  const calls: number[] = [];
  const runs: number[] = [];
  const runTask = async (c: RunContext) => {
    runs.push(c.task.fence);
    if (runs.length === 1) {
      await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true }));
      calls.push(c.signal.aborted ? 1 : 0);
    } else finish(c);
  };
  const p = runWorkers(opts({ runTask, signal: ctl.signal, concurrency: 1, sleep: advancingSleep, every: (_ms, fn) => { watch = fn; return () => {}; } }));
  await until(() => watch !== undefined);
  clock.advance(299_999); watch!();
  await tick(); await tick();
  assert.deepEqual(calls, [], "not stalled yet");
  clock.advance(1); watch!();
  await until(() => runs.length === 2);
  assert.deepEqual(calls, [1]);
  assert.equal(store.getTask("T1")!.infra, 1);
  const crash = store.listEvents("T1").filter((e) => e.type === "task.transition").map((e) => e.payload as { event: string; detail?: string }).find((p) => p.event === "infra-error");
  assert.match(crash?.detail ?? "", /stalled/);
  ctl.abort();
  await p;
});

test("heartbeat through ctx.event keeps a long run alive and extends the lease in the store", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  let leaseAtStart = "";
  let c1: RunContext | undefined;
  let release: () => void = () => {};
  const runTask = async (c: RunContext) => { c1 = c; leaseAtStart = store.getTask("T1")!.leaseUntil!; await new Promise<void>((r) => { release = r; }); finish(c); };
  const p = runWorkers(opts({ runTask, signal: ctl.signal, concurrency: 1 }));
  await until(() => c1 !== undefined);
  clock.advance(59_000); c1!.event();
  assert.equal(store.getTask("T1")!.leaseUntil, leaseAtStart, "no renewal before 60 s");
  clock.advance(1_000); c1!.event();
  assert.equal(store.getTask("T1")!.leaseUntil, new Date(clock.ms() + LEASE_MS).toISOString());
  release();
  ctl.abort();
  await p;
});

test("a worker whose lease was taken over cannot write through ctx.write, and its run is aborted at the next heartbeat", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  const errs: unknown[] = [];
  let c1: RunContext | undefined;
  const runTask = async (c: RunContext) => {
    c1 = c;
    await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true }));
  };
  const p = runWorkers(opts({ runTask, signal: ctl.signal, concurrency: 1, onError: (e) => errs.push(e) }));
  await until(() => c1 !== undefined);
  // the lease runs out and another process reaps and re-claims the task
  clock.advance(LEASE_MS + 1);
  const other = makeDeps(store, clock.now);
  const { reapExpired, dispatchNext } = await import("./claim.ts");
  reapExpired(other);
  clock.advance(300_000);
  assert.ok(dispatchNext(other, "other-process").claimed);
  assert.throws(() => c1!.write(() => store.appendEvent({ taskId: "T1", type: "late" })), (e) => e instanceof StoreError && e.code === "LEASE_LOST");
  assert.equal(store.listEvents("T1").some((e) => e.type === "late"), false);
  clock.advance(60_000); c1!.event();
  await until(() => c1!.signal.aborted);
  await until(() => errs.length === 1);
  ctl.abort();
  await p;
  assert.equal(store.getTask("T1")!.leaseOwner, "other-process", "the new holder keeps its lease");
});

test("a lease shorter than stall + heartbeat is refused at start", async () => {
  const ctl = new AbortController();
  await assert.rejects(runWorkers(opts({ runTask: async () => {}, signal: ctl.signal, deps: makeDeps(store, clock.now, { leaseMs: 370_000 }) })), RangeError);
  await assert.rejects(runWorkers(opts({ runTask: async () => {}, signal: ctl.signal, concurrency: 4 })), RangeError);
});

/** Time passes by sleeping: each poll moves the injected clock, so a backoff is crossed without waiting. */
const advancingSleep = (ms: number, signal: AbortSignal): Promise<void> => {
  if (signal.aborted) return Promise.resolve();
  clock.advance(ms);
  return new Promise((r) => setImmediate(r));
};

for (const how of ["returns without moving the task", "throws"] as const) {
  test(`a runTask that ${how} is a failure of the runner: crash row with backoff, BLOCKED at the infra ceiling after exactly 3 calls`, async () => {
    queued(store, { id: "T1", project: "p", maxRuns: 5 });
    const ctl = new AbortController();
    const calls: number[] = [];
    const errors: string[] = [];
    const runTask = async () => {
      calls.push(clock.ms());
      if (how === "throws") throw new Error("runner broke");
    };
    const p = runWorkers(opts({ runTask, signal: ctl.signal, concurrency: 1, sleep: advancingSleep, onError: (e) => errors.push((e as Error).message) }));
    await until(() => store.getTask("T1")!.status === "BLOCKED");
    ctl.abort();
    await p;
    const t = store.getTask("T1")!;
    assert.deepEqual([calls.length, t.status, t.infra, t.leaseOwner], [3, "BLOCKED", 3, null]);
    assert.ok(calls[1]! - calls[0]! >= backoffMs(1) && calls[2]! - calls[1]! >= backoffMs(2), `backoff between calls: ${calls.join(",")}`);
    assert.equal(errors.length, how === "throws" ? 3 : 0);
  });
}

test("a runner that stops on the shutdown signal without moving the task is not charged", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const ctl = new AbortController();
  let started = false;
  const p = runWorkers(opts({ signal: ctl.signal, concurrency: 1, runTask: async (c) => { started = true; await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true })); } }));
  await until(() => started);
  ctl.abort();
  await p;
  assert.equal(store.getTask("T1")!.infra, 0);
});
