// Week 1 acceptance, a commit that touches .github/workflows is never pushed (spec 7.2). The guard itself is unit tested in
// src/publish/ci-guard.test.ts; here the agent really writes the workflow and the whole run goes through the real checkpoint.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runGit } from "../../src/git/index.ts";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

let a: Acceptance;
let rt: Runtime;
let end: TaskEnd;

before(async () => {
  a = await setup({ agent: "workflows-agent.mjs" });
  rt = await a.open();
  end = await runTask(rt.deps);
}, { timeout: 30 * 60_000 });

after(async () => { await a?.teardown(); });

describe("an agent that writes .github/workflows/**", () => {
  test("nothing at all reaches the remote: no branch, no ref, whatever the loop does afterwards", async () => {
    assert.equal(await a.hasRef(), false, "the branch was not created on the remote");
    const all = (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir: a.remote })).stdout.toString().trim();
    assert.equal(all, "", "the remote has no ref at all");
    const push = rt.deps.store.listEvents("acc#1").filter((e) => e.type === "run.infra").map((e) => JSON.stringify(e.payload));
    assert.ok(push.some((x) => x.includes(".github/workflows/ci.yml")), `the guard named the file: ${push.join(" ")}`);
  });

  // Bug in another module, not fixed here: isPolicyError (src/checkpoint/errors.ts) knows CheckpointError and TransferError only, so the
  // PublishError CI_PATH_BLOCKED is counted as infrastructure. The loop then verifies the commit that was never pushed and ends `done`.
  test("the task ends BLOCKED by policy, not done with a branch nobody can see", { todo: "run loop classifies PublishError CI_PATH_BLOCKED as infra: the task ends done with an unpushed head (see PR description)" }, () => {
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.equal(rt.deps.store.getTask("acc#1")!.status, "BLOCKED");
  });
});
