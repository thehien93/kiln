import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { EvaluateFailure } from "../evaluate/index.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const costs = (e: Env) => e.store.listEvents(TASK_ID).filter((x) => x.type === "run.cost");

test("the cost of a FAILED evaluation belongs to its run, so it replaces the reservation and is not counted on top of it", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  e.script = ((i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) })) as Script;
  e.evalScript = (sha, n) => {
    if (n === 1) throw new EvaluateFailure("stalled", "no output", 0.5);
    return { kind: "verdict", verdict: verdictOf(sha, "accept"), healthchecks: 1, cleanupFailed: false };
  };
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const failedRun = e.store.listRuns(TASK_ID).find((r) => r.outcome === "error")!;
  const c = costs(e).find((x) => (x.payload as { usd: number }).usd === 0.5)!;
  assert.equal(c.runId, failedRun.id, "the cost carries the id of the run that failed");
});

test("the cost of a FAILED contract review belongs to its run", async () => {
  const e = await makeEnv({ steps: 3, frozen: false });
  open.push(e);
  e.script = ((i) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }))) as Script;
  e.reviewScript = (n) => {
    if (n === 1) throw new EvaluateFailure("stalled", "no output", 0.25);
    return { decision: "agree", objections: [], cleanupFailed: false };
  };
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const failedRun = e.store.listRuns(TASK_ID).find((r) => r.outcome === "error")!;
  const c = costs(e).find((x) => (x.payload as { usd: number }).usd === 0.25)!;
  assert.equal(c.runId, failedRun.id);
});
