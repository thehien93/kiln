import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { RunInput } from "../adapters/agent/index.ts";
import { CHECKED_EVENT } from "./dossier-guard.ts";
import { runTask } from "./loop.ts";
import { broken, isRepair } from "./oops-kit.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Options, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(o: Options = {}): Promise<Env> {
  const e = await makeEnv(o);
  open.push(e);
  return e;
}
const checks = (e: Env) => e.store.listEvents(TASK_ID).filter((x) => x.type === CHECKED_EVENT).map((x) => x.payload as { label: string; intact: boolean; added?: string[]; removed?: string[] });
const finishAll: Script = (i: RunInput) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });

/** The same guard stands around every kind of agent run: the evaluator, the contract review and the planner each end as a policy failure. */
describe("a change of the dossier during the other kinds of run", () => {
  test("an evaluation: a file is removed", async () => {
    const e = await env({ steps: 3 });
    e.script = finishAll;
    e.evalScript = (sha) => { unlinkSync(join(e.deps.dossier.root, "contract.md")); return { kind: "verdict", verdict: verdictOf(sha, "accept"), healthchecks: 1, cleanupFailed: false }; };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /removed: contract\.md/);
    assert.equal(e.evalCalls.length, 1, "never retried");
    assert.deepEqual(checks(e).at(-1)!.removed, ["contract.md"]);
    assert.equal(e.store.listEvents(TASK_ID).some((x) => x.type === "evidence.stored" && JSON.stringify(x.payload).includes("verdict")), false, "no verdict was stored after the difference");
  });

  test("a contract review: a file is added; the contract is not frozen", async () => {
    const e = await env({ frozen: false });
    e.script = (i, n) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : finishAll(i, n));
    e.reviewScript = () => { writeFileSync(join(e.deps.dossier.root, "notes.txt"), "x"); return { decision: "agree", objections: [], cleanupFailed: false }; };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.deepEqual(checks(e).at(-1)!.added, ["notes.txt"]);
    assert.equal(e.reviewCalls, 1);
    assert.equal(e.calls.agent.filter((i) => i.stage === "implement").length, 0, "no implement run was started");
  });

  test("a plan run: a file is added", async () => {
    const e = await env({ frozen: false });
    e.script = () => { writeFileSync(join(e.deps.dossier.root, "plan-notes.txt"), "x"); return resultOf({ plan: planWith(3) }); };
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.equal(e.calls.agent.length, 1);
    assert.deepEqual(checks(e).at(-1)!.added, ["plan-notes.txt"]);
  });

  test("an oops run: a file is changed; the task is blocked as policy, not as an environment failure, and no second repair is tried", async () => {
    const { e } = await broken();
    const inner = e.script;
    e.script = ((i, n) => { if (isRepair(i.brief)) writeFileSync(join(e.deps.dossier.root, "task.yaml"), "task_id: evil\n"); return (inner as Script)(i, n); }) as Script;
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /changed: task\.yaml/);
    assert.equal(e.calls.agent.filter((i) => isRepair(i.brief)).length, 1);
  });
});
