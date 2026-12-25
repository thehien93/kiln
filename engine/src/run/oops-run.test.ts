import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { recoverCrashedRuns } from "../checkpoint/index.ts";
import { FakeGithub } from "../pr/test-fixtures.ts";
import { RunAborted } from "./abort.ts";
import { clientOf } from "./finalize-kit.ts";
import { refTip, verifiedBySha } from "./facts.ts";
import { runTask } from "./loop.ts";
import { OOPS_EVENT, OOPS_ROLE } from "./oops.ts";
import { broken, events, isRepair, open, snap } from "./oops-kit.ts";
import { recoverEngine } from "./recovery.ts";
import { FAIL, PASS, REF, TASK_ID, handoffOf, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

afterEach(() => { for (const e of open.splice(0)) e.close(); });

/** The scheduler stops the task while the repair agent runs. */
async function killedInRepair(): Promise<Env> {
  const { e, ctl } = await broken();
  const inner = e.script;
  e.script = ((i, n) => { if (isRepair(i.brief)) { ctl.abort(new Error("shutdown")); return resultOf({ exitReason: "aborted" } as never); } return (inner as Script)(i, n); }) as Script;
  await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
  return e;
}

describe("the oops run under the scheduler (signal, recovery, graded heads, Finalize), through runTask", () => {
  test("the repair agent gets the scheduler's signal, and a stop is RunAborted: nothing is written after it and the run stays open", async () => {
    const { e, ctl } = await broken();
    const inner = e.script;
    let before = "";
    e.script = ((i, n) => { if (isRepair(i.brief)) { ctl.abort(new Error("shutdown")); before = snap(e); return resultOf({ exitReason: "aborted" } as never); } return (inner as Script)(i, n); }) as Script;
    await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
    const call = e.calls.agent.find((i) => isRepair(i.brief))!;
    assert.equal(call.signal, ctl.signal, "the very signal of the scheduler");
    assert.equal(snap(e), before, "no refusal, no block, no infra after the stop");
    assert.equal(e.store.getTask(TASK_ID)!.infra, 0);
    assert.deepEqual(e.store.listRuns(TASK_ID).filter((r) => r.role === OOPS_ROLE).map((r) => r.endedAt), [null]);
  });

  test("a kill during the repair: the recovery of the engine start closes the run row, and the task goes on without a second repair run", async () => {
    const e = await killedInRepair();
    assert.equal(e.store.listOpenRuns().length, 1, "the killed run is open");
    const ctx = {
      project: e.git, store: e.deps.store, clock: e.deps.clock, tmpDir: e.deps.tmpDir, outputPaths: [], home: e.home, redact: (t: string) => t,
      pushFor: () => { throw new Error("an oops run is never pushed by the recovery"); },
      slots: { list: async () => [], destroy: async () => undefined },
    };
    await recoverEngine({ startup: async () => await recoverCrashedRuns(ctx), store: e.deps.store, agentEnv: e.deps.agentEnv }, { root: mkdtempSync(join(tmpdir(), "kiln-sweep-")) });
    assert.deepEqual(e.store.listOpenRuns(), [], "the recovery closed the row");
    assert.equal(await refTip(e.git.engineGit, REF), null, "nothing of the repair was pushed or kept by the recovery");
    e.deps.signal = new AbortController().signal;
    const end = await runTask(e.deps);
    assert.equal(e.store.listRuns(TASK_ID).filter((r) => r.role === OOPS_ROLE).length, 1, "the run that was used stays the only one");
    assert.equal(e.calls.agent.filter((i) => isRepair(i.brief)).length, 1);
    assert.deepEqual([end.status, end.reason], ["blocked", "setup_failed"]);
    assert.equal(e.store.listRuns(TASK_ID).every((r) => r.endedAt !== null), true);
    assert.deepEqual(events(e, OOPS_EVENT).map((x) => (x.payload as { phase: string }).phase), ["refused"]);
  });

  test("the head after a repair is graded like any head: the loop verifies it (graded against the base) before an agent or the evaluator uses it", async () => {
    const { e } = await broken();
    const end = await runTask(e.deps);
    assert.equal(end.status, "done", end.detail);
    const repaired = (events(e, OOPS_EVENT)[0]!.payload as { head: string }).head;
    assert.equal(e.calls.verify.includes(repaired), true, "verify ran on the repaired head");
    assert.equal(verifiedBySha(e.store, TASK_ID, e.base).get(repaired)?.passed, true, "and the verdict is a graded one for this base");
  });

  test("through runTask: after a repair that passes verify a PR is opened for a graded head; after one that fails verify the task is BLOCKED before Finalize (the guard in Finalize itself is tested in oops-final.test.ts)", async () => {
    const good = await broken();
    const gh = new FakeGithub();
    good.e.deps.finalize = { client: clientOf(good.e, gh), knownSecrets: [] };
    good.e.evalScript = (sha) => ({ kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    const end = await runTask(good.e.deps);
    assert.equal(end.status, "done", end.detail);
    assert.equal(gh.prs.length, 1);
    assert.equal(verifiedBySha(good.e.store, TASK_ID, good.e.base).get((await refTip(good.e.git.engineGit, REF))!)?.passed, true, "the PR head is a graded head");

    const bad = await broken();
    bad.e.setupFails = () => false;
    bad.e.deps.appSetupRunner = async () => ({ passed: false, logTail: "ERR start: left@1.0.0 is gone" });
    const failApp = { kind: "app_failed", failure: { stage: "start", outcome: "failed", reason: "exit 1", logTail: "boom", verifyId: "v", cleanupFailed: false } } as const;
    bad.e.evalScript = (sha, n) => (n === 1 ? failApp : { kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: verdictOf(sha, "accept") });
    bad.e.verifyScript = (sha) => (sha !== bad.e.base && bad.e.calls.verify.length > 1 ? FAIL : PASS);
    const gh2 = new FakeGithub();
    bad.e.deps.finalize = { client: clientOf(bad.e, gh2), knownSecrets: [] };
    const end2 = await runTask(bad.e.deps);
    assert.equal(end2.status, "blocked", end2.detail);
    assert.equal(bad.e.evalCalls.length <= 1, true, "the repaired head is never evaluated");
    assert.equal(gh2.prs.length, 0, "no pull request for a head that did not pass verify");
    assert.deepEqual(events(bad.e, "pr.opened"), []);
  });
});
