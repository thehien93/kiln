import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { Store } from "../store/index.ts";
import { createManagedPool } from "./slots.ts";
import { bounded, makeDeps, manualClock, queued, step, tempDb } from "./testkit.ts";
import { runWorkers } from "./worker.ts";
import type { Slot } from "../workspace/index.ts";

// Lesson AN: a cleanup acts only on what has no live owner. Here the owner is a runner of this very process.
const db = tempDb("slots-live");
after(() => db.cleanup());
let n = 0;
let clock = manualClock();
let store: Store;
beforeEach(() => {
  clock = manualClock();
  store = Store.open(`${db.dir}/l-${n++}.sqlite`, { clock: clock.now });
});

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

test("a slot is not given back while the runner that holds it is still running, even when its task already left the slot states", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const destroyed: string[] = [];
  const pool = createManagedPool({
    store, projectId: "p", size: 2, slot: { image: "x" } as never, now: clock.now,
    create: async (o) => ({ slotId: o.slotId }) as unknown as Slot,
    destroy: async (_p, slotId) => { destroyed.push(slotId); },
    report: () => {},
  });
  const ctl = new AbortController();
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  const run = runWorkers({
    deps: makeDeps(store), workerPrefix: "w", concurrency: 2, signal: ctl.signal, nowMs: clock.ms, every: () => () => {}, pollMs: 1,
    sleep: () => tick(), slots: { pool, alert: () => {} }, onError: (e) => { throw e; },
    runTask: async (ctx) => {
      // The task leaves the slot states (as when a person or the reconciler blocks it) while this runner goes on with its slot.
      step(store, ctx.task.id, "setup-ok", { skipsPlan: true });
      step(store, ctx.task.id, "blocked");
      started();
      await gate;
    },
  });
  try {
    await bounded(running, "the runner started");
    for (let i = 0; i < 50; i++) await tick(); // the other worker polls (and sweeps) many times meanwhile
    assert.deepEqual(destroyed, [], "the live runner's slot was destroyed under it");
    assert.deepEqual(pool.holders(), ["T1"]);
  } finally {
    open();
    ctl.abort();
    await bounded(run, "workers stop");
  }
  assert.deepEqual(pool.holders(), [], "once the runner is done its slot is given back");
});

test("a task that comes back to a worker while it still holds its slot gets that same slot in its context, not none", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const pool = createManagedPool({
    store, projectId: "p", size: 2, slot: { image: "x" } as never, now: clock.now,
    create: async (o) => ({ slotId: o.slotId }) as unknown as Slot,
    destroy: async () => undefined,
    report: () => {},
  });
  const ctl = new AbortController();
  const seen: (string | undefined)[] = [];
  const run = runWorkers({
    deps: makeDeps(store), workerPrefix: "w", concurrency: 1, signal: ctl.signal, nowMs: clock.ms, every: () => () => {}, pollMs: 1,
    sleep: () => tick(), slots: { pool, alert: () => {} }, onError: (e) => { throw e; },
    runTask: async (ctx) => {
      seen.push(ctx.slot?.slotId);
      if (seen.length === 1) { step(store, ctx.task.id, "setup-ok", { skipsPlan: true }); return; } // gives the lease back mid-task: the slot stays with the task
      ctl.abort();
    },
  });
  await bounded(run, "workers stop");
  assert.deepEqual(seen, ["s0", "s0"], "the second run of the task had its slot");
});

// One mechanism for a slot that cannot be had: a full pool is a wait (worker-hardening and slots tests: nothing charged), a create that FAILS is one infra charge, made by the worker.
test("a slot that fails to be made charges exactly one infra to the task, runTask is not called, the lease goes back", async () => {
  queued(store, { id: "T1", project: "p", maxRuns: 5 });
  const pool = createManagedPool({
    store, projectId: "p", size: 1, slot: { image: "x" } as never, now: clock.now,
    create: async () => { throw new Error("docker create failed"); },
    destroy: async () => undefined,
    report: () => {},
  });
  const ctl = new AbortController();
  let calls = 0;
  const errors: string[] = [];
  const run = runWorkers({
    deps: makeDeps(store), workerPrefix: "w", concurrency: 1, signal: ctl.signal, nowMs: clock.ms, every: () => () => {}, pollMs: 1,
    sleep: () => { ctl.abort(); return tick(); }, slots: { pool, alert: () => {} }, onError: (e) => { errors.push(String(e)); },
    runTask: async () => { calls++; },
  });
  await bounded(run, "workers stop");
  const t = store.getTask("T1")!;
  assert.equal(calls, 0);
  assert.equal(t.infra, 1, `one charge, not two (errors: ${errors.join(" | ")})`);
  assert.equal(t.leaseOwner, null);
  assert.deepEqual(pool.holders(), [], "the failed slot is not held");
});
