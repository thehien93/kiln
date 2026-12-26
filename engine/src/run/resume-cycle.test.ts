import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ANSWERS_EVENT } from "../resume/answers.ts";
import { resumeTask } from "../resume/act.ts";
import { runTask } from "./loop.ts";
import { TASK_ID, handoffOf, makeEnv, planWith, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const LIMITS = { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 };
const planning: Script = (i) => (i.stage === "plan" ? resultOf({ plan: planWith(3) }) : resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }));

/** The reviewer objects every time: the first run ends BLOCKED (contract objected twice). */
async function objected(): Promise<Env> {
  const e = await makeEnv({ frozen: false });
  open.push(e);
  e.script = planning;
  e.reviewScript = () => ({ decision: "object", objections: ["AC 2 has no way to be checked"], cleanupFailed: false });
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, end.reason, e.reviewCalls], ["blocked", "contract_objected", 2]);
  return e;
}
const resume = (e: Env, answers?: Parameters<typeof resumeTask>[0]["answers"]) => {
  const lock = e.store.acquireTaskLock(TASK_ID);
  try { return resumeTask({ store: e.store, taskId: TASK_ID, lock, limits: LIMITS, redact: (t) => t, answers }); } finally { e.store.releaseTaskLock(lock); }
};
const batch = (text: string) => ({ anchorId: 1, items: [{ id: 2, login: "maint", text }], notWriters: 1, unchecked: 0, cut: false, truncated: false });

test("criterion 2: after a resume the objections of the contract count from the resume, so the planner gets its chance again (not blocked at the first objection)", async () => {
  const e = await objected();
  assert.equal(resume(e).kind, "resumed");
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, end.reason], ["blocked", "contract_objected"]);
  assert.equal(e.reviewCalls, 4, "two more reviews: one objection sends the planner back, the second blocks again");
  assert.equal(e.calls.agent.filter((i) => i.stage === "plan").length, 4);
});

test("criterion 4: the answers of people with write access reach the next run's brief as fenced data, with the id of each comment, and are spent once the task is blocked again", async () => {
  const e = await objected();
  assert.equal(resume(e, batch("AC 2 means the saved name is shown on the next page")).kind, "resumed");
  assert.equal(e.store.listEvents(TASK_ID).filter((x) => x.type === ANSWERS_EVENT).length, 1);
  const before = e.calls.agent.length;
  await runTask(e.deps);
  const brief = e.calls.agent[before]!.brief;
  assert.match(brief, /Answers of people with write access/);
  assert.match(brief, /Comment 2 by maint:/);
  assert.match(brief, /AC 2 means the saved name is shown/);
  assert.match(brief, /ticket-answers/, "inside a fence of its own");
  assert.equal(e.store.getTask(TASK_ID)!.status, "BLOCKED", "blocked again");
  assert.equal(resume(e).kind, "resumed");
  const next = e.calls.agent.length;
  await runTask(e.deps);
  assert.doesNotMatch(e.calls.agent[next]!.brief, /AC 2 means the saved name/, "the task was blocked again and resumed without answers: the old ones are spent");
});

test("criterion 4: a resume without answers adds no section to the brief", async () => {
  const e = await objected();
  resume(e);
  const before = e.calls.agent.length;
  await runTask(e.deps);
  assert.doesNotMatch(e.calls.agent[before]!.brief, /Answers of people with write access/);
});
