// Week 2 acceptance, the whole loop on real containers (spec 6.2, 6.3, 11 week 2). `kiln run` is driven end to end: real runner,
// real verify container, real app container and real eval container, with the real checkout check. Only the two CLIs are scripts:
// the implementer (`loop-agent.mjs`) and the evaluator (`eval-fake.mjs`).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runGit } from "../../src/git/index.ts";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { passingChecks } from "../../src/verify/test-fixture.ts";
import { setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

// The app answers with the files of the checkout it runs from, so the evaluator can tell one head from another.
const APP = 'import http from "node:http";\nimport { readdirSync } from "node:fs";\nhttp.createServer((q, r) => r.end("app of a checkout with src: " + readdirSync("src").sort().join(","))).listen(Number(process.env.PORT), "0.0.0.0");\n';
const HEALTH = 'fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n';
const V3 = ["node", "-e", "process.exit(require('fs').existsSync('src/bad.txt') ? 1 : 0)"];
const checks = (): Record<string, unknown> => {
  const c = passingChecks() as { tiers: Record<string, unknown> };
  return { ...c, tiers: { ...c.tiers, V3: { commands: [V3] } } };
};
const options = (plan: string[]) => ({
  agent: "loop-agent.mjs", checks: checks(), makefile: "START_CMD = node tools/app.mjs\nHEALTHCHECK_CMD = node tools/health.mjs\n",
  extra: { "tools/app.mjs": APP, "tools/health.mjs": HEALTH }, evaluate: { fake: "eval-fake.mjs", plan },
});
const TASK = "acc#1";

/** `hold.a` is set as soon as the harness exists, so that `after` removes its images and containers also when `open` or `runTask` throws. */
async function drive(plan: string[], hold: { a?: Acceptance }): Promise<{ a: Acceptance; rt: Runtime; end: TaskEnd }> {
  const a = await setup(options(plan));
  hold.a = a;
  const rt = await a.open();
  return { a, rt, end: await runTask(rt.deps) };
}
const ev = (rt: Runtime, type: string): Array<{ payload: any }> => rt.deps.store.listEvents(TASK).filter((e) => e.type === type) as Array<{ payload: any }>;
/** The verdicts kept in the dossier, oldest run first. */
function verdicts(rt: Runtime): Array<{ decision: string; head_sha: string; acceptance_criteria: Array<{ evidence: string }> }> {
  const root = join(rt.deps.dossier.root, "evidence");
  const out: Array<{ decision: string; head_sha: string; acceptance_criteria: Array<{ evidence: string }> }> = [];
  for (const d of readdirSync(root).sort()) {
    try { out.push(JSON.parse(readFileSync(join(root, d, "verdict.json"), "utf8"))); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  return out;
}

describe("a task that fails verify once and is rejected once fixes itself, on real containers", () => {
  let a: Acceptance;
  let rt: Runtime;
  let end: TaskEnd;
  const hold: { a?: Acceptance } = {};
  before(async () => { ({ a, rt, end } = await drive(["reject", "accept"], hold)); }, { timeout: 40 * 60_000 });
  after(async () => { await hold.a?.teardown(); });

  test("it ends PR_OPEN with two attempts: one verify fail and one reject", () => {
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    const t = rt.deps.store.getTask(TASK)!;
    assert.equal(t.status, "PR_OPEN");
    assert.equal(t.attempts, 2);
    assert.equal(a.evalRuns(), 2, "the evaluator ran for the two heads that passed verify, and never for the one that failed it");
  });

  test("the verify finding and the evaluator's finding each reached the next implement run", async () => {
    assert.equal((await a.show("probe/saw-verify-finding.txt")).trim(), "true");
    assert.equal((await a.show("probe/saw-evaluator-finding.txt")).trim(), "true");
  });

  test("the evaluator reached the running app of the exact head, and its verdicts are in the dossier: reject, then accept of a different head", () => {
    const v = verdicts(rt);
    assert.deepEqual(v.map((x) => x.decision), ["reject", "accept"]);
    assert.notEqual(v[0]!.head_sha, v[1]!.head_sha);
    const seen = v.map((x) => x.acceptance_criteria[0]!.evidence);
    assert.match(seen[0]!, /step5\.txt/, "the app of the rejected head had its files");
    assert.doesNotMatch(seen[0]!, /fixed\.txt/, "and not the fix, which does not exist yet");
    assert.match(seen[1]!, /fixed\.txt/, "the app of the accepted head is the exact commit with the fix, not the earlier one");
    assert.equal(v[1]!.head_sha, ev(rt, "run.verified").filter((e) => e.payload.passed).at(-1)!.payload.sha, "the accepted head is the last head that passed verify");
  });

  test("the branch on the remote is the accepted head, with the fix", async () => {
    assert.equal((await runGit(["rev-parse", "refs/heads/kiln/acc-1"], { gitDir: a.remote })).stdout.toString().trim(), verdicts(rt)[1]!.head_sha);
    assert.equal(await a.show("src/fixed.txt"), "fixed what the evaluator found\n");
    assert.equal(await a.hasRef("refs/heads/kiln/acc-1"), true);
  });
});

describe("an evaluator that changes a file of its checkout is caught and the task is BLOCKED", () => {
  let a: Acceptance;
  let rt: Runtime;
  let end: TaskEnd;
  const hold: { a?: Acceptance } = {};
  before(async () => { ({ a, rt, end } = await drive(["edit"], hold)); }, { timeout: 40 * 60_000 });
  after(async () => { await hold.a?.teardown(); });

  test("BLOCKED by policy, and the verdict it printed is not used", () => {
    assert.equal(a.evalRuns(), 1);
    assert.deepEqual([end.status, end.reason], ["blocked", "evaluator_tampered"], end.detail);
    assert.equal(rt.deps.store.getTask(TASK)!.status, "BLOCKED");
    assert.equal(verdicts(rt).length, 0, "no verdict of that run was kept");
    assert.equal(ev(rt, "run.infra").length, 0, "a tampering evaluator is not an infrastructure retry");
  });
});
