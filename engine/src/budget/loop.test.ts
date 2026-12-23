import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { reservedUsdOf } from "./index.ts";
import { runTask } from "../run/loop.ts";
import { reserve } from "../run/perform.ts";
import { activeSwitch, pause } from "../run/switches.ts";
import { TASK_ID, handoffOf, makeEnv, resultOf } from "../run/test-kit.ts";
import type { Env, Options } from "../run/test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(o: Options): Promise<Env> {
  const e = await makeEnv(o);
  open.push(e);
  return e;
}
const status = (e: Env): string => e.store.getTask(e.deps.cfg.task.task_id)!.status;

test("AC1 in the loop: the daily budget stops the next spawn, and the task is not blocked", async () => {
  const e = await env({ steps: 9, limits: { run_budget_usd: 3, task_budget_usd: 40, daily_budget_usd: 4 } });
  e.script = (input, n) => resultOf({ costUsd: 3, handoff: handoffOf(input, { completed_steps: [`plan#${n}`] }) });
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, end.reason], ["paused", "daily_budget"]);
  assert.deepEqual(e.calls.agent.map((i) => i.budgetUsd), [3, 1], "the second run is cut to what the day has left");
  assert.notEqual(status(e), "BLOCKED");
  assert.equal(e.store.listRuns(TASK_ID).length, 2, "no third run was reserved");
});

test("AC1 in the loop: a pause flag of this project stops the spawn; a flag of another project does not", async () => {
  const e = await env({ steps: 1 });
  e.deps.activeSwitch = () => activeSwitch(e.home, "proj");
  pause(e.home, "other", new Date("2026-12-24T10:00:00Z"), "ann");
  e.script = (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
  assert.equal((await runTask(e.deps)).status, "done", "the other project's pause is not ours");
  assert.equal(e.calls.agent.length, 1);
});

test("AC2 in the loop: this project's pause flag stops every role before it spawns", async () => {
  const e = await env({ steps: 1, frozen: false });
  e.deps.activeSwitch = () => activeSwitch(e.home, "proj");
  pause(e.home, "proj", new Date("2026-12-24T10:00:00Z"), "ann");
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, end.reason], ["paused", "kill_switch"]);
  assert.match(end.detail, /pause\.proj/);
  assert.equal(e.calls.agent.length, 0);
  assert.equal(e.store.listRuns(TASK_ID).length, 0);
});

test("a pause set after the loop's own checks and before the reservation still stops the spawn", async () => {
  const e = await env({ steps: 1 });
  let calls = 0;
  // Call 1 is the loop's check, 2 is prepareRun's check after the workspace is made, 3 is the one inside the reservation.
  e.deps.activeSwitch = () => (++calls < 3 ? undefined : { name: "pause.proj", source: "kiln pause", at: "t", by: "ann" });
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, end.reason], ["paused", "kill_switch"]);
  assert.equal(calls, 3);
  assert.equal(e.calls.agent.length, 0);
  assert.equal(e.store.listRuns(TASK_ID).length, 0);
});

test("reserve(): runs still in flight count, so the third spawn of a 4 USD task is BLOCKED with reason budget and the second got the 1 USD left", async () => {
  const e = await env({ steps: 1, limits: { run_budget_usd: 3, task_budget_usd: 4 } });
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 20 });
  const a = reserve(e.deps);
  const b = reserve(e.deps, "plan");
  assert.ok("id" in a && "id" in b);
  assert.deepEqual([reservedOf(e, a.id), reservedOf(e, b.id)], [3, 1]);
  const c = reserve(e.deps);
  assert.ok("status" in c);
  assert.deepEqual([c.status, c.reason], ["blocked", "budget"]);
  assert.equal(status(e), "BLOCKED");
});
const reservedOf = (e: Env, runId: number): number | undefined => reservedUsdOf(e.store, TASK_ID, runId);
