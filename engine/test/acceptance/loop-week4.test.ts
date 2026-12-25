// Week 4 acceptance (spec 11): the loop's rows of the Reconciler list, through `runTask` (the production loop over the store, the dossier and the real git
// repositories; only the model CLIs, verify and the evaluator container are scripted by the loop's own test kit).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { RunInput } from "../../src/adapters/agent/index.ts";
import { EvaluateFailure } from "../../src/evaluate/index.ts";
import { runTask } from "../../src/run/loop.ts";
import { move } from "../../src/run/transition.ts";
import { PASS, TASK_ID, handoffOf, makeEnv, resultOf, seedRunning, planWith, verdictOf } from "../../src/run/test-kit.ts";
import type { Env, Script } from "../../src/run/test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const finishAll = (i: RunInput) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
const task = (e: Env) => e.store.getTask(TASK_ID)!;
const accept = (sha: string) => ({ kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") }) as const;

for (const [name, code] of [["the evaluator crashes", "stalled"], ["the evaluator answers with a verdict that fails the schema", "verdict_invalid"]] as const) {
  test(`an evaluator failure that is infra (${name}): EVALUATING runs again, infra is counted once, attempts do not change, no implement run is spawned, the second answer is the verdict`, async () => {
    const e = await makeEnv({ steps: 3 });
    open.push(e);
    e.script = finishAll as Script;
    e.evalScript = (sha, n) => { if (n === 1) throw new EvaluateFailure(code, "scripted"); return accept(sha); };
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.deepEqual([task(e).attempts, task(e).infra], [0, 1]);
    assert.equal(e.evalCalls.length, 2, "evaluated twice");
    assert.equal(e.calls.agent.length, 1, "the agent ran once");
    assert.equal(task(e).status, "PR_OPEN");
  });
}

test("the engine restarts while a task is VERIFYING: verify runs again for that head and the task goes on to EVALUATING and the accept", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  seedRunning(e, 20);
  move(e.deps, "done", { newStepsDone: false }); // the state after a crash between two writes: VERIFYING, no verify result for the head
  assert.equal(task(e).status, "VERIFYING");
  e.script = finishAll as Script; // plan steps all done: the head that verify passes is complete
  e.verifyScript = () => PASS;
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  assert.ok(e.calls.verify.length >= 1, "verify ran again");
  assert.ok(e.store.listEvents(TASK_ID).some((x) => x.type === "run.verified"), "and left its result");
  assert.equal(task(e).status, "PR_OPEN");
  assert.equal(e.evalCalls.length, 1);
  assert.equal(task(e).infra, 0);
});

test("max_runs counts the run of every role: the planner, the implementer and the evaluator each reserved one, and the task's counter is their sum", async () => {
  const e = await makeEnv({ frozen: false });
  open.push(e);
  e.script = ((i: RunInput) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : finishAll(i))) as Script;
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const roles = e.store.listEvents(TASK_ID).filter((x) => x.type === "run.reserved").map((x) => (x.payload as { role: string }).role);
  for (const role of ["plan", "implement", "evaluate"]) assert.ok(roles.includes(role), `a run of the ${role} role was reserved: ${roles.join(",")}`);
  assert.ok(roles.length >= 3, `more than one role reserved a run: ${roles.join(",")}`);
  assert.equal(e.store.getTask(TASK_ID)!.runs, roles.length, "the counter that max_runs limits is the number of reservations, whatever the role");
});
