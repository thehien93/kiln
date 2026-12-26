import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { briefFor } from "./brief.ts";
import { FINDINGS_EVENT } from "./summary.ts";
import { runGit } from "../git/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { resumeTask } from "../resume/act.ts";
import { step } from "../scheduler/testkit.ts";
import { HEAD_ADOPTED_EVENT, lastBlock } from "../state/index.ts";
import { DIFF_CHECKED_EVENT } from "./diff-facts.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { REF, TASK_ID, handoffOf, makeEnv, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const finishAll = (i: Parameters<Script>[0]) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
const BRANCH = REF.replace("refs/heads/", "");

/** A task that went to PR_OPEN with the engine's head, then someone else moved the branch (the table's `head-diverged`); the person's commit adds `files`. */
async function blockedByHead(files: Record<string, string>): Promise<{ e: Env; engineHead: string; theirs: string }> {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  e.script = finishAll as Script;
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const engineHead = (await refTip(e.git.engineGit, REF))!;
  assert.equal(e.evalCalls.length, 1);
  step(e.store, TASK_ID, "head-diverged");
  assert.equal(e.store.getTask(TASK_ID)!.status, "BLOCKED");
  const theirs = await commitFiles(e.git.engineGit, { "a.txt": "one\n", ...files }, { parent: engineHead, branch: BRANCH, message: "by a person" });
  return { e, engineHead, theirs };
}

function resume(e: Env, theirs: string) {
  const lock = e.store.acquireTaskLock(TASK_ID);
  try {
    return resumeTask({ store: e.store, taskId: TASK_ID, lock, limits: { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 }, redact: (t) => t, adoption: { project: e.deps.cfg.project.id, ref: REF, sha: theirs } });
  } finally { e.store.releaseTaskLock(lock); }
}

test("criterion 3, through the real loop: the person's head is verified and evaluated, and the earlier accept does not carry over", async () => {
  const { e, engineHead, theirs } = await blockedByHead({ "person.txt": "a person was here\n" });
  const r = resume(e, theirs);
  assert.equal(r.kind, "resumed", JSON.stringify(r));
  assert.equal(e.store.getPushState(e.deps.cfg.project.id, REF).lastPushedSha, theirs);
  assert.deepEqual(e.store.listEvents(TASK_ID).filter((x) => x.type === HEAD_ADOPTED_EVENT).map((x) => x.payload), [{ sha: theirs }]);
  const verifiedBefore = e.calls.verify.length;
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  assert.deepEqual(e.calls.verify.slice(verifiedBefore), [theirs], "the person's head was verified, nothing else");
  assert.equal(e.evalCalls.length, 2, "the evaluator judged again: the earlier accept is void");
  assert.equal(e.evalCalls[1]!.headSha, theirs);
  assert.notEqual(e.evalCalls[1]!.headSha, engineHead);
  assert.equal(e.calls.agent.length, 1, "no agent ran: the person's head goes to verify and evaluate, not to implement");
  assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
});

test("criterion 3, through the real loop: the guardrail checks see the person's commits (a suppression they added is a fact, and the engine does not take an accept over it)", async () => {
  const { e, theirs } = await blockedByHead({ "x.ts": "// @ts-ignore\nconst a: number = \"no\";\n" });
  assert.equal(resume(e, theirs).kind, "resumed");
  await runTask(e.deps);
  const checked = e.store.listEvents(TASK_ID).filter((x) => x.type === DIFF_CHECKED_EVENT).map((x) => x.payload as { sha: string; facts: { path: string; kind: string }[] });
  const mine = checked.find((p) => p.sha === theirs);
  assert.ok(mine, "the diff check ran on the person's head");
  assert.deepEqual(mine.facts.map((f) => [f.path, f.kind]), [["x.ts", "ts_ignore"]]);
  assert.ok(e.store.listEvents(TASK_ID).some((x) => x.type === "task.transition" && (x.payload as { event?: string }).event === "reject"), "the engine did not carry the earlier accept over to a head with a suppression");
});

test("criterion 3, the same SHA: a person who puts the branch back to the head the engine once accepted gets a new verify and a new evaluation, not the old verdict", async () => {
  const { e, engineHead } = await blockedByHead({});
  await runGit(["update-ref", REF, engineHead], { gitDir: e.git.engineGit }); // the person pushed back to the head that was accepted once
  assert.equal(resume(e, engineHead).kind, "resumed");
  const verifiedBefore = e.calls.verify.length;
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  assert.deepEqual(e.calls.verify.slice(verifiedBefore), [engineHead], "verified again: the earlier verify result is void");
  assert.equal(e.evalCalls.length, 2, "evaluated again: the earlier accept is void");
  assert.equal(e.evalCalls[1]!.headSha, engineHead);
});

test("criterion 3: the findings of an evaluator of before the person's head are not in the brief of the next run", async () => {
  const { e, theirs } = await blockedByHead({});
  e.store.appendEvent({ taskId: TASK_ID, type: FINDINGS_EVENT, payload: { decision: "reject", headSha: "d".repeat(40), text: "OLD-FINDING-TEXT the button is red" } });
  const req = (label: string) => ({ label, attempt: 1, previousHandoffInvalid: false, stage: "implement" as const });
  assert.match(await briefFor(e.deps, req("before-adoption"), null), /OLD-FINDING-TEXT/, "before the adoption the finding is shown");
  assert.equal(resume(e, theirs).kind, "resumed");
  assert.doesNotMatch(await briefFor(e.deps, req("after-adoption"), null), /OLD-FINDING-TEXT/);
});

for (const status of ["foreign", "missing", "lease_failed"] as const) {
  test(`criterion 3: a push that ended ${status} blocks the task as head-diverged, so that resume takes the head in (not the general row)`, async () => {
    const e = await makeEnv({ steps: 3 });
    open.push(e);
    e.script = finishAll as Script;
    e.pushStatus = status;
    const end = await runTask(e.deps);
    assert.deepEqual([end.status, end.reason], ["blocked", `push_${status}`]);
    assert.equal(lastBlock(e.store.listEvents(TASK_ID)).blockedReason, "head-diverged");
    const blocked = e.store.listEvents(TASK_ID).filter((x) => x.type === "task.blocked").at(-1)!.payload as { failure_class: string };
    assert.equal(blocked.failure_class, "policy");
    const without = (() => { const lock = e.store.acquireTaskLock(TASK_ID); try { return resumeTask({ store: e.store, taskId: TASK_ID, lock, limits: { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 }, redact: (t) => t }); } finally { e.store.releaseTaskLock(lock); } })();
    assert.equal((without as { code?: string }).code, "head-needed", "resume asks for the head instead of going back to a stage");
  });
}
