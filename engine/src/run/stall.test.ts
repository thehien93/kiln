import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { join } from "node:path";
import { Store } from "../store/index.ts";
import { makeDeps, manualClock } from "../scheduler/testkit.ts";
import { runWorkers } from "../scheduler/worker.ts";
import type { RunContext } from "../scheduler/worker.ts";
import { createSlotPool } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { fencedStore } from "./fenced-store.ts";
import { runTask } from "./loop.ts";
import { evaluateLimitMs } from "./step-limits.ts";
import { TASK_ID, handoffOf, makeEnv, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";
import { move } from "./transition.ts";

const open: { close(): void }[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
const STEP_MS = 30_000;
/** The loop runs real git processes: wait for a condition in real time, bounded. */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), what);
}

test("the real workers and a real loop: an evaluation that never settles keeps the run alive for its limit, then the stall watch ends it, the slot is released and the task is claimed again", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const clock = manualClock();
  // The scheduler's own handle on the same file, with the injected clock: leases and backoffs are read from it.
  const sched = Store.open(join(e.dir, "kiln.sqlite"), { clock: clock.now });
  open.push(sched);
  const finishAll: Script = (i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
  e.script = finishAll;
  const accept = e.evalScript;
  let evals = 0;
  e.evalScript = (head, n) => (++evals === 1 ? new Promise(() => undefined) : accept(head, n));
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 10 });
  move(e.deps, "readiness-ok");

  const destroyed: string[] = [];
  const pool = createSlotPool({
    projectId: "proj", size: 1, slot: { image: "x" } as never, report: () => {},
    create: async (o) => ({ slotId: o.slotId }) as unknown as Slot,
    destroy: async (_p, slotId) => { destroyed.push(slotId); },
  });
  let beat: (() => void) | undefined;
  let watch: (() => void) | undefined;
  const aborts: unknown[] = [];
  const errors: unknown[] = [];
  const runs: { signal: AbortSignal }[] = [];
  const ctl = new AbortController();
  const body = async (c: RunContext): Promise<void> => {
    runs.push(c);
    c.signal.addEventListener("abort", () => aborts.push(c.signal.reason), { once: true });
    await runTask({ ...e.deps, store: fencedStore(sched, c.write), signal: c.signal, onEvent: c.event, now: clock.ms, every: (_ms, fn) => { beat = fn; return () => { beat = undefined; }; } });
  };
  const workers = runWorkers({
    deps: makeDeps(sched), runTask: body, signal: ctl.signal, workerPrefix: "w", concurrency: 1, nowMs: clock.ms,
    sleep: async (ms, signal) => { if (!signal.aborted) clock.advance(ms); await new Promise((r) => setTimeout(r, 5)); },
    every: (_ms, fn) => { watch = fn; return () => { watch = undefined; }; },
    slots: { pool, alert: () => {} }, onError: (err) => { errors.push(err); },
  });
  workers.catch((err: unknown) => { errors.push(err); });
  await until(() => evals === 1 || errors.length > 0, "started");
  assert.deepEqual(errors.map(String), [], `status ${e.store.getTask(TASK_ID)!.status}`);
  assert.equal(evals, 1, "the evaluation started");
  assert.deepEqual(pool.holders(), [TASK_ID], "the task holds its slot");

  const limit = evaluateLimitMs(e.deps.cfg);
  let elapsed = 0;
  let beats = 0;
  while (aborts.length === 0 && elapsed < limit + 20 * 60_000) {
    clock.advance(STEP_MS);
    elapsed += STEP_MS;
    if (beat !== undefined) beats++;
    beat?.();
    watch?.();
    await tick();
  }
  assert.equal(aborts.length, 1, "the stall watch ended the run");
  assert.ok(elapsed >= limit, `not before the limit: ${elapsed} < ${limit}`);
  assert.ok(elapsed <= limit + 5 * 60_000 + 2 * STEP_MS, `and within the stall time after it: ${elapsed}`);
  assert.ok(beats > 100, "it was kept alive until then");
  assert.match(String((aborts[0] as Error).message), /no event/);

  await until(() => runs.length === 2, "the task was claimed again");
  assert.equal(runs.length, 2, "the task was claimed again");
  await until(() => e.store.listEvents(TASK_ID).some((x) => x.type === "task.completed"), "the second run finished");
  assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN", "and the second run reached the accept");
  assert.ok(destroyed.length >= 1, "the slot of the first run was removed");
  ctl.abort();
  await workers;
  assert.deepEqual(pool.holders(), []);
  assert.ok(errors.length >= 1, "the first run's failure was reported, not swallowed");
});
