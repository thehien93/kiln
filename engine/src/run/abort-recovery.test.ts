import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recoverCrashedRuns } from "../checkpoint/index.ts";
import { RunAborted } from "./abort.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const spent = (e: Env): number => e.store.spendWithin({ project: "proj", taskId: TASK_ID, fallbackUsd: e.deps.cfg.limits.run_budget_usd, limit: 100 }).usd;
const snap = (e: Env): string => JSON.stringify([e.store.listEvents(TASK_ID), e.store.getTask(TASK_ID), e.store.listRuns(TASK_ID)]);

/** The REAL recovery of the engine start (docker stubbed: no slot exists), then the task is run again. */
async function recoverThenGoOn(e: Env, goOn: () => void): Promise<void> {
  const ctx = {
    project: e.git, store: e.deps.store, clock: e.deps.clock, tmpDir: e.deps.tmpDir, outputPaths: [], home: e.home, redact: (t: string) => t,
    pushFor: () => { throw new Error("nothing is pushed for a run without an assignment"); },
    slots: { list: async () => [], destroy: async () => undefined },
  };
  const before = spent(e);
  assert.equal(e.store.listOpenRuns().length, 1, "the stopped run is open");
  await recoverEngine({ startup: async () => await recoverCrashedRuns(ctx), store: e.deps.store, agentEnv: e.deps.agentEnv }, { root: mkdtempSync(join(tmpdir(), "kiln-sweep-")) });
  assert.deepEqual(e.store.listOpenRuns(), [], "no run is left open: the reconciler no longer takes the task as running");
  const closed = e.store.listRuns(TASK_ID).at(-1)!;
  assert.equal(closed.outcome, "crashed-unassigned");
  assert.equal(spent(e), before, "the whole reservation is the cost, neither dropped nor counted twice");
  const settled = snap(e);
  assert.deepEqual((await recoverCrashedRuns(ctx)).outcomes, [], "a second pass finds nothing");
  assert.equal(snap(e), settled, "and changes nothing");
  goOn();
  e.deps.signal = new AbortController().signal;
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  assert.equal(e.store.getTask(TASK_ID)!.infra, 1, "the crash counted once, as for any run that died");
}

async function env(): Promise<{ e: Env; ctl: AbortController }> {
  const e = await makeEnv({ steps: 3, frozen: false });
  open.push(e);
  const ctl = new AbortController();
  e.deps.signal = ctl.signal;
  e.deps.onEvent = () => undefined;
  const script: Script = (i) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }));
  e.script = script;
  return { e, ctl };
}

test("an abort during an evaluation: the recovery of the next start closes the run once, with its reservation as cost, and the task goes on", async () => {
  const { e, ctl } = await env();
  const accept = e.evalScript;
  e.evalScript = () => new Promise(() => { ctl.abort(new Error("shutdown")); });
  await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
  await recoverThenGoOn(e, () => { e.evalScript = accept; });
});

test("an abort during a contract review: the same", async () => {
  const { e, ctl } = await env();
  const agree = e.reviewScript;
  e.reviewScript = () => new Promise(() => { ctl.abort(new Error("shutdown")); });
  await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
  await recoverThenGoOn(e, () => { e.reviewScript = agree; });
});

test("a kill (the engine dies, nothing is written after) during an evaluation leaves the same row, and the same recovery closes it", async () => {
  const { e } = await env();
  const accept = e.evalScript;
  e.evalScript = () => { e.loseLease(); throw new Error("the engine is gone"); };
  await assert.rejects(runTask(e.deps));
  e.regainLease();
  await recoverThenGoOn(e, () => { e.evalScript = accept; });
});
