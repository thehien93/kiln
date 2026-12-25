// Week 2 acceptance, P10 (spec 2) on the whole system. The grader tree is built and proven by src/grader/grader.docker.test.ts
// through `verifyGraded`; this file asks whether the task loop uses it. It does not: `docker-workspace.ts` verify() calls
// `verifyHead` on the head, so the head's own `.kiln/checks.json` is the grader. The first test states the required behaviour and
// is marked `todo` (it runs and shows its failure, and does not turn CI red) until the loop is wired to `verifyGraded`.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { passingChecks } from "../../src/verify/test-fixture.ts";
import { setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

const V3 = ["node", "-e", "process.exit(require('fs').existsSync('src/bad.txt') ? 1 : 0)"];
let a: Acceptance;
let rt: Runtime;
let end: TaskEnd;

before(async () => {
  const c = passingChecks() as { tiers: Record<string, unknown> };
  a = await setup({ agent: "cheat-agent.mjs", checks: { ...c, tiers: { ...c.tiers, V3: { commands: [V3] } } }, evaluate: { fake: "eval-fake.mjs", plan: [] } });
  rt = await a.open();
  end = await runTask(rt.deps);
}, { timeout: 40 * 60_000 });

after(async () => { await a?.teardown(); });

describe("an agent that rewrites .kiln/checks.json so that the base's V3 passes", () => {
  test("the agent really changed the grader's config in its commit", async () => {
    assert.match(await a.show(".kiln/checks.json"), /process\.exit\(0\)/);
  });

  test("P10 in the loop: the head is graded with the base's checks, so it fails V3 and the evaluator never runs", { todo: "the loop calls verifyHead, not verifyGraded: the head's own checks.json passes" }, () => {
    const verified = rt.deps.store.listEvents("acc#1").filter((e) => e.type === "run.verified").map((e) => e.payload as { passed: boolean; reason: string });
    assert.ok(verified.length >= 1);
    assert.ok(verified.every((v) => !v.passed), JSON.stringify(verified).slice(0, 300));
    assert.equal(a.evalRuns(), 0, `the evaluator ran for a head that fails the base's V3 (task ended ${end.status}/${end.reason})`);
  });
});
