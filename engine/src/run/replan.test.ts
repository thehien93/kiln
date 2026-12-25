import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { RunInput } from "../adapters/agent/index.ts";
import { contractVersion, readPlan } from "../dossier/index.ts";
import { runTask } from "./loop.ts";
import { CONTRACT_REVIEWED_EVENT } from "./contract-review.ts";
import { REPLAN_EVENT, VERSION_EVENT } from "./replan.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf } from "./test-kit.ts";
import type { Env, Options, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(o: Options = {}): Promise<Env> {
  const e = await makeEnv(o);
  open.push(e);
  return e;
}
const task = (e: Env) => e.store.getTask(TASK_ID)!;
const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);
const isPlan = (i: RunInput): boolean => i.stage === "plan";

/** Run 1 (v1, 3 steps) declares plan#1 and plan#2 done and asks for a re-plan; the planner answers a 2 step plan; later implement runs finish it. */
function replanning(blocker = "the API changed under us"): Script {
  let implement = 0;
  return (i) => {
    if (isPlan(i)) return resultOf({ plan: planWith(2) });
    implement += 1;
    if (implement === 1) return resultOf({ handoff: handoffOf(i, { status: "replan", blocker, completed_steps: ["plan#1", "plan#2"] }) });
    return resultOf({ handoff: handoffOf(i, { status: "done", completed_steps: ["plan#1", "plan#2"] }) });
  };
}

describe("a replan handoff is a new contract version (issue 27, first comment)", () => {
  test("the task goes back to the Plan stage with the reason, the new contract is reviewed again, the old one is kept", async () => {
    const e = await env({ steps: 3 });
    e.script = replanning();
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    assert.equal(task(e).status, "PR_OPEN");
    assert.deepEqual(e.calls.agent.map((i) => i.stage), ["implement", "plan", "implement"]);
    assert.match(e.calls.agent[1]!.brief, /asked for a new plan/);
    assert.match(e.calls.agent[1]!.brief, /the API changed under us/);
    assert.match(e.calls.agent[1]!.brief, /plan#3/, "the planner sees the steps of the contract it replaces");
    assert.equal(e.reviewCalls, 1, "the new contract is reviewed once");
    assert.equal(events(e, CONTRACT_REVIEWED_EVENT).length, 1);
    assert.equal(task(e).attempts, 1, "a re-plan costs one attempt");
    assert.equal(contractVersion(e.deps.dossier), 2);
    assert.equal(readPlan(e.deps.dossier, 1)!.steps.length, 3, "version 1 is kept");
    assert.equal(readPlan(e.deps.dossier)!.steps.length, 2, "the newest version is the one in force");
    assert.equal(readFileSync(join(e.deps.dossier.root, "contract.md"), "utf8"), "# contract\n");
    assert.match(readFileSync(join(e.deps.dossier.root, "contract.v2.md"), "utf8"), /plan#2/);
    assert.equal(existsSync(join(e.deps.dossier.root, "plan.v2.json")), true);
    assert.equal(events(e, REPLAN_EVENT).length, 1);
    assert.equal((events(e, VERSION_EVENT)[0]!.payload as { version: number }).version, 2);
  });

  test("a step that was done under version 1 is not done under version 2 although its id repeats", async () => {
    const e = await env({ steps: 3 });
    e.script = replanning();
    await runTask(e.deps);
    const implementRuns = e.calls.agent.filter((i) => i.stage === "implement");
    assert.equal(implementRuns.length, 2, "run 1 declared plan#1 and plan#2 under version 1: version 2 still needs its own run");
    const progress = JSON.parse(readFileSync(join(e.deps.dossier.root, "progress.json"), "utf8")) as { steps: { id: string; status: string; run_id?: string }[] };
    assert.deepEqual(progress.steps.map((s) => s.status), ["done", "done"]);
    assert.ok(progress.steps.every((s) => s.run_id !== "r-0001"), "no step of version 2 is credited to the run of version 1");
  });

  test("two objections to the new contract block it; the count starts again for each version", async () => {
    const e = await env({ steps: 3 });
    e.script = replanning();
    e.reviewScript = () => ({ decision: "object", objections: ["criterion 2 is not covered"], cleanupFailed: false });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "contract_objected"], end.detail);
    assert.equal(e.reviewCalls, 2, "one objection sends the planner back once, the second blocks");
    assert.equal(contractVersion(e.deps.dossier), 1, "an objected contract is never written");
  });

  test("each version has its own single objection: one for version 1 and one for version 2 do not add up to a block", async () => {
    const e = await env({ steps: 3, frozen: false });
    let planner = 0;
    let implement = 0;
    e.script = (i) => {
      if (isPlan(i)) return resultOf({ plan: planWith(planner++ < 2 ? 3 : 2) });
      implement += 1;
      if (implement === 1) return resultOf({ handoff: handoffOf(i, { status: "replan", blocker: "new facts" }) });
      return resultOf({ handoff: handoffOf(i, { status: "done", completed_steps: ["plan#1", "plan#2"] }) });
    };
    e.reviewScript = (n) => ({ decision: n === 1 || n === 3 ? "object" : "agree", objections: n === 1 || n === 3 ? ["not covered"] : [], cleanupFailed: false });
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    assert.equal(e.reviewCalls, 4);
    assert.equal(contractVersion(e.deps.dossier), 2);
  });
});
