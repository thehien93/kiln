import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { EvalBox } from "../evaluate/container.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { MAKEFILE, prismaProject } from "../verify/test-prisma.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { runTask } from "./loop.ts";
import { openCase } from "../../test/run/services-kit.ts";
import { verdictOf } from "./test-kit.ts";

// The Prisma fixture of decision D3 (verify/test-prisma.ts) through the loop (#178): `prisma generate` and `migrate deploy` run against a
// clean database in the verify and in the app of the evaluator, and the app answers with the one migrated row each time.
const START = "START_CMD = node --no-warnings app.mjs";
const HEALTH = `HEALTHCHECK_CMD = node -e "fetch('http://127.0.0.1:3000').then((r)=>r.json()).then((j)=>process.exit(j.items===1?0:1),()=>process.exit(1))"`;

let t: TestEnv;
let verifyImage: string;
before(async () => {
  t = await setupTestEnv();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
}, { timeout: 30 * 60_000 });
after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

test("a Prisma project is verified against a clean database and its app starts against another one for the evaluator", { timeout: 40 * 60_000 }, async () => {
  const taskId = "sv#30";
  let evaluated = 0;
  const c = await openCase(t, verifyImage, {
    n: 30, services: "\n  services: [postgres]", v3: "node --no-warnings check/app-check.mjs", files: { ...prismaProject(), ".gitignore": "node_modules\ngenerated\n.cache\n", Makefile: `${MAKEFILE}\n${START}\n${HEALTH}\n` },
    tune: (y) => y.replace("writable_paths: [.cache, coverage, test-results]", "writable_paths: [.cache, coverage, test-results, generated, node_modules/.cache]")
      .replace("dependency_paths: [node_modules]", 'dependency_paths: [node_modules]\n  rebuild: { manager: pnpm, packages: ["@prisma/engines", "prisma"] }').replace("stage_timeout_min: 10", "stage_timeout_min: 30"),
    open: {
      allow: ["binaries.prisma.sh:443"],
      evaluatorApi: { ensureEvalImage: async () => "kiln-eval-unused", reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }) },
      evaluatorForTests: { runEvaluator: async (i) => { evaluated++; return { verdict: { ...verdictOf(i.headSha, "accept"), task_id: taskId }, box: undefined as unknown as EvalBox }; } },
    },
    fakeEvaluator: false,
  });
  try {
    const end = await runTask(c.rt.deps);
    const v = c.rt.deps.store.listEvents(c.id).filter((e) => e.type === VERIFIED_EVENT).map((e) => e.payload as VerifiedPayload);
    assert.equal(v.at(-1)?.passed, true, `${v.at(-1)?.reason ?? ""} ${JSON.stringify(end)}`);
    assert.equal(evaluated, 1, "the app started (its healthcheck saw the migrated row) and the evaluator ran");
    assert.equal(end?.status, "done");
  } finally {
    await c.finish();
  }
});
