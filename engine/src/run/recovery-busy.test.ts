import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recordAssignment, recoverCrashedRuns } from "../checkpoint/index.ts";
import type { RecoverContext } from "../checkpoint/index.ts";
import { reserveWithBudget } from "../budget/index.ts";
import { Store, StoreError, claimLease, withFence } from "../store/index.ts";
import { makeDeps, manualClock } from "../scheduler/testkit.ts";
import { runWorkers } from "../scheduler/worker.ts";
import type { RunContext } from "../scheduler/worker.ts";
import { createSlotPool } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { RunAborted } from "./abort.ts";
import { fencedStore } from "./fenced-store.ts";
import { move } from "./transition.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const CHILD = new URL("../checkpoint/recover-child.ts", import.meta.url).pathname;
const open: { close(): void }[] = [];
const kids: { kill(s: "SIGKILL"): boolean; pid?: number }[] = [];
afterEach(() => { for (const k of kids.splice(0)) k.kill("SIGKILL"); for (const e of open.splice(0)) e.close(); });
const wait = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), what);
};

/** A task whose evaluation was stopped by a shutdown: one run is open and has no assignment (the reviewer's probe). */
async function stopped(): Promise<{ e: Env; path: string; runId: number }> {
  const e = await makeEnv({ steps: 3, frozen: false });
  open.push(e);
  const ctl = new AbortController();
  e.deps.signal = ctl.signal;
  e.deps.onEvent = () => undefined;
  const script: Script = (i) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }));
  e.script = script;
  e.evalScript = () => new Promise(() => { ctl.abort(new Error("shutdown")); });
  await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
  const runs = e.store.listOpenRuns();
  assert.equal(runs.length, 1, "the stopped run is open");
  return { e, path: join(e.dir, "kiln.sqlite"), runId: runs[0]!.id };
}

/** The real recovery of an engine start, on its own handle of the file (docker stubbed: no slot exists). */
function ctxOn(e: Env, store: Store, now: () => Date, self?: string): RecoverContext {
  return {
    project: e.git, store, clock: now, tmpDir: e.deps.tmpDir, outputPaths: [], home: e.home, redact: (t: string) => t,
    pushFor: () => { throw new Error("nothing is pushed for a run without an assignment"); },
    slots: { list: async () => [], destroy: async () => undefined },
    ...(self === undefined ? {} : { self: { taskId: self } }),
  };
}
const handle = (path: string, now: () => Date): Store => { const s = Store.open(path, { clock: now }); open.push(s); return s; };
const actions = (r: { outcomes: { action: string; why?: string }[] }): string[] => r.outcomes.map((o) => `${o.action}${o.why === undefined ? "" : `:${o.why}`}`);
const claim = (s: Store): void => {
  const t = s.getTask(TASK_ID)!;
  claimLease(s, { taskId: TASK_ID, worker: "w-live", leaseMs: 3_600_000, expect: { status: t.status, stage: t.stage, version: t.version }, guard: () => null });
};

test("the reviewer's probe: run:<task> held by a live holder, the recovery on another handle leaves the unassigned run open and writes nothing", async () => {
  const { e, path, runId } = await stopped();
  const holder = handle(path, e.deps.clock);
  const lock = holder.acquireTaskLock(`run:${TASK_ID}`);
  const other = handle(path, e.deps.clock);
  const before = JSON.stringify([other.listEvents(TASK_ID), other.getTask(TASK_ID), other.listRuns(TASK_ID)]);
  const rep = await recoverCrashedRuns(ctxOn(e, other, e.deps.clock));
  assert.deepEqual(actions(rep), ["skipped:run-locked"]);
  assert.equal(other.getRun(runId)!.endedAt, null, "the run is still open");
  assert.equal(JSON.stringify([other.listEvents(TASK_ID), other.getTask(TASK_ID), other.listRuns(TASK_ID)]), before, "nothing was written");
  holder.releaseTaskLock(lock);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, other, e.deps.clock))), ["unassigned"], "a later pass recovers it once the holder is gone");
  assert.deepEqual(other.listOpenRuns(), []);
});

test("a task with a live lease of a worker is skipped; the same task after the lease ran out is recovered", async () => {
  const { e, path, runId } = await stopped();
  const sched = handle(path, e.deps.clock);
  claim(sched);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, sched, e.deps.clock))), ["skipped:leased"]);
  assert.equal(sched.getRun(runId)!.endedAt, null);
  assert.equal(sched.getTask(TASK_ID)!.leaseOwner, "w-live", "the lease is untouched");
  const later = (): Date => new Date(e.deps.clock().getTime() + 2 * 3_600_000);
  const after = handle(path, later);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, after, later))), ["unassigned"]);
  assert.deepEqual(after.listOpenRuns(), []);
});

test("the caller's own task (it holds run:<task> and says so by name) is recovered; another task's name does not exempt this one", async () => {
  const { e, path } = await stopped();
  const mine = handle(path, e.deps.clock);
  const lock = mine.acquireTaskLock(`run:${TASK_ID}`);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, handle(path, e.deps.clock), e.deps.clock, "proj#99"))), ["skipped:run-locked"]);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, mine, e.deps.clock, TASK_ID))), ["unassigned"]);
  mine.releaseTaskLock(lock);
});

test("two real processes: one holds run:<task>, the other recovers and skips; after the holder is killed the next pass closes the run once", async () => {
  const { e, path, runId } = await stopped();
  const marker = join(mkdtempSync(join(tmpdir(), "kiln-busy-")), "ready");
  const holder = spawn(process.execPath, [CHILD, "hold", path, TASK_ID, marker], { stdio: "ignore" });
  kids.push(holder);
  await wait(() => existsSync(marker), "the holder took its lock");
  const run = (): string[] => {
    const r = spawnSync(process.execPath, [CHILD, "recover", path, TASK_ID], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    return (JSON.parse(r.stdout) as { action: string; why: string | null }[]).map((o) => `${o.action}${o.why === null ? "" : `:${o.why}`}`);
  };
  assert.deepEqual(run(), ["skipped:run-locked"]);
  assert.equal(e.store.getRun(runId)!.endedAt, null);
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("exit", r));
  assert.deepEqual(run(), ["unassigned"], "a holder that is gone (its pid is dead) is no holder");
  assert.deepEqual(run(), [], "closed once: a second pass finds nothing");
  assert.equal(e.store.getRun(runId)!.outcome, "crashed-unassigned");
});

test("a run closed by the recovery counts its reservation once; the late run.cost of that run replaces it and is not added to it", async () => {
  const { e, path, runId } = await stopped();
  const s = handle(path, e.deps.clock);
  const spent = (): number => s.spendWithin({ project: "proj", taskId: TASK_ID, fallbackUsd: e.deps.cfg.limits.run_budget_usd, limit: 100 }).usd;
  const reserved = spent();
  const own = s.listEvents(TASK_ID).filter((v) => v.runId === runId && v.type === "run.reserved").map((v) => (v.payload as { usd: number }).usd);
  assert.equal(own.length, 1);
  assert.ok(own[0]! > 0, "the open run counts its reservation");
  await recoverCrashedRuns(ctxOn(e, s, e.deps.clock));
  assert.equal(spent(), reserved, "closing does not change the sum");
  assert.equal(s.getRun(runId)!.endedAt === null, false);
  s.appendEvent({ taskId: TASK_ID, runId, type: "run.cost", payload: { usd: 0.25 } });
  const replaced = reserved - own[0]! + 0.25;
  assert.equal(spent(), replaced, "the reported cost replaces the reservation");
  await recoverCrashedRuns(ctxOn(e, s, e.deps.clock));
  assert.equal(spent(), replaced, "and a second pass adds nothing");
});

test("an assigned run of a busy task is skipped before any slot is listed or destroyed, and its row and events stay as they are", async () => {
  const { e, path, runId } = await stopped();
  const holder = handle(path, e.deps.clock);
  recordAssignment(holder, TASK_ID, runId, { projectId: "proj", slotId: "s1", runLabel: "r-0001", role: "implement", attempt: 1, agent: { runtime: "claude", model: "m" }, assignedSha: e.base, ref: "refs/heads/kiln/proj-1" });
  const lock = holder.acquireTaskLock(`run:${TASK_ID}`);
  const calls: string[] = [];
  const ctx = { ...ctxOn(e, handle(path, e.deps.clock), e.deps.clock), slots: { list: async () => { calls.push("list"); return []; }, destroy: async () => { calls.push("destroy"); } } };
  const before = JSON.stringify(holder.listEvents(TASK_ID));
  assert.deepEqual(actions(await recoverCrashedRuns(ctx)), ["skipped:run-locked"]);
  assert.equal(holder.getRun(runId)!.endedAt, null);
  assert.equal(JSON.stringify(holder.listEvents(TASK_ID)), before);
  assert.deepEqual(calls.filter((c) => c === "destroy"), [], "no slot was destroyed");
  holder.releaseTaskLock(lock);
  claim(holder);
  assert.deepEqual(actions(await recoverCrashedRuns(ctx)), ["skipped:leased"]);
  assert.deepEqual(calls.filter((c) => c === "destroy"), []);
});

test("task A's start-up recovery while task B is evaluated by the real workers leaves B's run open; B's own run is not touched either", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const clock = manualClock();
  const sched = Store.open(join(e.dir, "kiln.sqlite"), { clock: clock.now });
  open.push(sched);
  const finishAll: Script = (i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
  e.script = finishAll;
  let evaluating = false;
  e.evalScript = () => { evaluating = true; return new Promise(() => undefined); };
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 10 });
  move(e.deps, "readiness-ok");
  const pool = createSlotPool({ projectId: "proj", size: 1, slot: { image: "x" } as never, report: () => {}, create: async (o) => ({ slotId: o.slotId }) as unknown as Slot, destroy: async () => {} });
  const ctl = new AbortController();
  const body = async (c: RunContext): Promise<void> => { await runTask({ ...e.deps, store: fencedStore(sched, c.write), signal: c.signal, onEvent: c.event, now: clock.ms, every: () => () => {} }); };
  const workers = runWorkers({
    deps: makeDeps(sched), runTask: body, signal: ctl.signal, workerPrefix: "w", concurrency: 1, nowMs: clock.ms,
    sleep: async (_ms, signal) => { if (!signal.aborted) await new Promise((r) => setTimeout(r, 5)); },
    every: () => () => {}, slots: { pool, alert: () => {} }, onError: () => {},
  });
  workers.catch(() => undefined);
  await wait(() => evaluating, "B is being evaluated");
  const b = e.store.listOpenRuns();
  assert.equal(b.length, 1, "B has an open run");
  e.store.createTask({ id: "proj#2", project: "proj", maxRuns: 10 });
  const a = handle(join(e.dir, "kiln.sqlite"), clock.now);
  const rep = await recoverCrashedRuns(ctxOn(e, a, clock.now, "proj#2"));
  assert.deepEqual(rep.outcomes, [{ taskId: TASK_ID, runId: b[0]!.id, action: "skipped", why: "leased" }]);
  assert.equal(e.store.getRun(b[0]!.id)!.endedAt, null, "B's evaluation is still running");
  assert.deepEqual(pool.holders(), [TASK_ID]);
  ctl.abort();
  await Promise.race([workers, new Promise((r) => setTimeout(r, 3000))]);
});

/** A store whose look at the task, right after the recovery took `run:<task>` (the look of `idleOr`), is followed at once by a claim of another worker: the claim lands between the looks. */
function claimAfterFirstLook(real: Store, claimer: Store): Store {
  let armed = false;
  let looked = false;
  return new Proxy(real, {
    get(target, prop) {
      const v: unknown = target[prop as keyof Store];
      if (typeof v !== "function") return v;
      const fn = v as (...a: unknown[]) => unknown;
      if (prop === "acquireTaskLock") return (...a: unknown[]) => { const r = fn.apply(target, a); if (String(a[0]).startsWith("run:")) armed = true; return r; };
      if (prop !== "getTask") return fn.bind(target);
      return (...a: unknown[]) => {
        const r = fn.apply(target, a);
        if (armed && !looked) { looked = true; claim(claimer); }
        return r;
      };
    },
  });
}

test("a claim between the look and the write: the transaction of the write sees the lease, the run stays open and the outcome says so", async () => {
  const { e, path, runId } = await stopped();
  const claimer = handle(path, e.deps.clock);
  const store = claimAfterFirstLook(handle(path, e.deps.clock), claimer);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, store, e.deps.clock))), ["skipped:leased"]);
  assert.equal(claimer.getRun(runId)!.endedAt, null, "not closed");
  assert.equal(claimer.getTask(TASK_ID)!.leaseOwner, "w-live");
});

test("a claim after the first look and before the slot is destroyed: the slot is not destroyed and the run stays open", async () => {
  const { e, path, runId } = await stopped();
  const claimer = handle(path, e.deps.clock);
  recordAssignment(claimer, TASK_ID, runId, { projectId: "proj", slotId: "s1", runLabel: "r-0001", role: "evaluate", attempt: 1, agent: { runtime: "claude", model: "m" }, assignedSha: e.base, ref: "refs/heads/kiln/proj-1" });
  const destroyed: string[] = [];
  const slot = { projectId: "proj", slotId: "s1", containers: [], networks: [], volumes: [] };
  const ctx = { ...ctxOn(e, claimAfterFirstLook(handle(path, e.deps.clock), claimer), e.deps.clock), slots: { list: async () => [slot], destroy: async (p: string, id: string) => { destroyed.push(`${p}.${id}`); } } };
  assert.deepEqual(actions(await recoverCrashedRuns(ctx)), ["skipped:leased"]);
  assert.deepEqual(destroyed, [], "the new owner's slot was not touched");
  assert.equal(claimer.getRun(runId)!.endedAt, null);
  const later = handle(path, () => new Date(e.deps.clock().getTime() + 2 * 3_600_000));
  assert.deepEqual(actions(await recoverCrashedRuns({ ...ctx, store: later, clock: () => new Date(e.deps.clock().getTime() + 2 * 3_600_000) })), ["discarded"]);
  assert.deepEqual(destroyed, ["proj.s1"], "once nobody works on it the slot goes, once");
});

test("after the recovery the run counts once: the run total is unchanged, the spend is unchanged, and the next reservation adds exactly its own", async () => {
  const { e, path } = await stopped();
  const s = handle(path, e.deps.clock);
  const scope = { project: "proj", taskId: TASK_ID, fallbackUsd: e.deps.cfg.limits.run_budget_usd, limit: 100 };
  const runs = s.getTask(TASK_ID)!.runs;
  const spent = s.spendWithin(scope).usd;
  await recoverCrashedRuns(ctxOn(e, s, e.deps.clock));
  assert.equal(s.getTask(TASK_ID)!.runs, runs, "max_runs counts the run once");
  assert.equal(s.listRuns(TASK_ID).length, runs);
  assert.equal(s.spendWithin(scope).usd, spent);
  const r = reserveWithBudget({ store: s, limits: e.deps.cfg.limits, project: "proj", taskId: TASK_ID, role: "implement", now: e.deps.clock(), activeSwitch: () => undefined });
  assert.ok(r.allowed, "the budget still allows a run");
  assert.equal(s.getTask(TASK_ID)!.runs, runs + 1);
  assert.equal(Math.round((s.spendWithin(scope).usd - spent) * 1e6) / 1e6, e.deps.cfg.limits.run_budget_usd, "the new run adds its own reservation only");
});

test("an expired lease whose worker is still alive: the recovery closes the run, and the worker's late write is refused by the fence and writes nothing", async () => {
  const { e, path, runId } = await stopped();
  const sched = handle(path, e.deps.clock);
  const fence = claimLease(sched, { taskId: TASK_ID, worker: "w-slow", leaseMs: 60_000, expect: (() => { const t = sched.getTask(TASK_ID)!; return { status: t.status, stage: t.stage, version: t.version }; })(), guard: () => null }).fence;
  const later = (): Date => new Date(e.deps.clock().getTime() + 5 * 60_000);
  const after = handle(path, later);
  assert.deepEqual(actions(await recoverCrashedRuns(ctxOn(e, after, later))), ["unassigned"]);
  const seen = JSON.stringify(after.listEvents(TASK_ID));
  assert.throws(() => withFence(after, TASK_ID, fence, () => after.appendEvent({ taskId: TASK_ID, runId, type: "run.cost", payload: { usd: 1 } })), (err: unknown) => err instanceof StoreError && err.code === "LEASE_LOST");
  assert.equal(JSON.stringify(after.listEvents(TASK_ID)), seen, "nothing was written");
});
