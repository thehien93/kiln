import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { FakeGithub } from "../pr/test-fixtures.ts";
import { RunAborted } from "./abort.ts";
import { refTip } from "./facts.ts";
import { closeAll, passInput } from "./finalize-kit.ts";
import { finalizeOnly } from "./finalize-pass.ts";
import { runTask } from "./loop.ts";
import { OOPS_EVENT } from "./oops.ts";
import { broken, events, open } from "./oops-kit.ts";
import { verifyCommit } from "./steps.ts";
import { FAIL, PASS, REF, TASK_ID } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";
import { move } from "./transition.ts";

afterEach(() => { for (const e of open.splice(0)) e.close(); closeAll(); });

/** The repair run is adopted, the loop stops (scheduler) at the verify of its commit: the tip is the oops commit and nothing was graded for it. */
async function stoppedAtRepairedHead(): Promise<{ e: Env; head: string }> {
  const { e, ctl } = await broken();
  e.verifyScript = () => new Promise(() => { ctl.abort(new Error("shutdown")); });
  await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RunAborted);
  const head = (events(e, OOPS_EVENT)[0]!.payload as { head: string }).head;
  assert.equal(await refTip(e.git.engineGit, REF), head, "the tip is the commit of the oops run");
  assert.equal(events(e, "run.verified").length, 0, "no verdict was recorded for it");
  e.deps.signal = new AbortController().signal;
  return { e, head };
}

/** What a buggy evaluator step would leave: the findings say accept for `head` and the task is PR_OPEN. */
function forgeAccept(e: Env, head: string): void {
  move(e.deps, "done");
  move(e.deps, "verify-pass");
  e.store.appendEvent({ taskId: TASK_ID, type: "eval.findings", payload: { decision: "accept", headSha: head, text: "ok" } });
  move(e.deps, "accept");
  assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
}

describe("Finalize (the pending pass on a stored state) never takes the head that only the oops run made without a graded passing verdict for this base", () => {
  const cases: Array<[string, (e: Env, head: string) => Promise<void>]> = [
    ["no graded verdict at all", async () => undefined],
    ["a graded verdict that failed", async (e, head) => { e.verifyScript = () => FAIL; await verifyCommit(e.deps, head, "r-0009"); }],
    ["a graded passing verdict, but for another base", async (e, head) => { e.verifyScript = () => PASS; await verifyCommit(e.deps, head, "r-0009"); e.deps.cfg = { ...e.deps.cfg, baseSha: "c".repeat(40) }; }],
  ];
  for (const [name, prepare] of cases) {
    test(`${name}: no pull request, a person is told`, async () => {
      const { e, head } = await stoppedAtRepairedHead();
      await prepare(e, head);
      forgeAccept(e, head);
      const gh = new FakeGithub();
      const out = await finalizeOnly(passInput(e, gh));
      assert.equal(out.kind, "ran");
      assert.deepEqual(out.kind === "ran" ? [out.end?.status, out.end?.reason] : [], ["paused", "no_accepted_head"]);
      assert.equal(gh.prs.length, 0);
      assert.equal(events(e, "pr.opened").length, 0);
    });
  }
});
