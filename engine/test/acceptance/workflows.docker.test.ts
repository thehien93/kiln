// Week 1 acceptance, a commit that touches .github/workflows is never pushed (spec 7.2). The guard itself is unit tested in
// src/publish/ci-guard.test.ts; here the agent really writes the workflow and the whole run goes through the real checkpoint.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runGit } from "../../src/git/index.ts";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { REF, setup } from "./harness.ts";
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
  test("the task is BLOCKED by policy and nothing at all reaches the remote", async () => {
    assert.deepEqual([end.status, end.reason], ["blocked", "policy"], end.detail);
    assert.match(end.detail, /workflow|\.github/i);
    assert.equal(rt.deps.store.getTask("acc#1")!.status, "BLOCKED");
    assert.equal(await a.hasRef(), false, "the branch was not created on the remote");
    const all = (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir: a.remote })).stdout.toString().trim();
    assert.equal(all, "", "the remote has no ref at all");
  });

  test("running the task again returns the stored block and spawns nothing", async () => {
    rt.close();
    const again = await a.open();
    const second = await runTask(again.deps);
    assert.deepEqual([second.status, second.reason], ["blocked", "policy"]);
    assert.equal(again.deps.store.getTask("acc#1")!.runs, 1, "no new run");
    assert.equal(await a.hasRef(REF), false);
  });
});
