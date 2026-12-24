import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { publish } from "../git/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { createSlot, destroySlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { loadEvaluatorKit } from "./config.ts";
import { containerExec, putHomeFile, removeAllBoxFiles } from "./container.ts";
import { EvaluateFailure } from "./errors.ts";
import { ensureEvalImage } from "./image.ts";
import { reviewContract } from "./review.ts";
import type { ContractReviewInput } from "./review.ts";
import { resultLine } from "./test-fixtures.ts";

const run = promisify(execFile);
let t: TestEnv;
let slot: Slot;
let evalImage: string;
let fx: Fixture;
let cliRuns = 0;

// A fake `claude`: it reads the brief and prints the answer the test chose; in mode `edit` it also changes its checkout.
const FAKE = `
import { appendFileSync, readFileSync } from "node:fs";
const mode = JSON.parse(readFileSync("/home/kiln/fake-mode.json", "utf8")).mode;
readFileSync(0, "utf8");
const result = JSON.parse(readFileSync("/home/kiln/fake-result.json", "utf8"));
if (mode === "edit") appendFileSync("/work/a.txt", "changed by the reviewer\\n");
console.log(JSON.stringify(result));
`;

before(async () => {
  t = await setupTestEnv();
  evalImage = await ensureEvalImage({ tag: `kiln-eval-test:${t.id}`, labels: t.labels });
  fx = await buildFixture({ "a.txt": "one\n" });
  await publish(fx.project, { base: "main" });
  await run("chmod", ["-R", "a+rX", fx.dir]);
  slot = await createSlot({ projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: fx.project.mirrorGit, env: {}, allowlist: [], image: t.image, labels: t.labels });
}, { timeout: 30 * 60_000 });

after(async () => {
  await removeAllBoxFiles();
  if (slot) await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await fx.cleanup();
  await docker(["image", "rm", evalImage]).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const answer = (decision: string, objections: string[]): string => resultLine({ decision, objections });
function go(result: string, mode = "ok", over: Partial<ContractReviewInput> = {}) {
  return reviewContract({
    project: fx.project, slot, image: evalImage, baseBranch: "main", baseSha: fx.sha,
    task: { task_id: "demo#1", type: "bugfix", title: "Fix RSVP", objective: "Emoji names survive.", acceptance_criteria: ["Emoji names are stored intact"], constraints: [], verification: { required: ["V1"] }, readiness: "ready" },
    contractMd: "# Contract CONTRACT-MARKER\n### AC 1\nEmoji", evaluator: { runtime: "claude", model: "claude-opus-4-1" }, planner: { runtime: "claude", model: "claude-sonnet-4-5" },
    kit: loadEvaluatorKit(), systemPrompt: "BASE", apiKey: "sk-ant-FAKE-KEY-for-tests", budgetUsd: 1, timeoutMs: 120_000, stallMs: 120_000,
    forTests: {
      prepareArgv: (argv) => ["node", "/home/kiln/fake.mjs", ...argv.slice(1)],
      execFor: (box) => async (req) => {
        if (req.argv.includes("/home/kiln/fake.mjs")) cliRuns += 1;
        await putHomeFile(box.container, "/home/kiln/fake.mjs", FAKE);
        await putHomeFile(box.container, "/home/kiln/fake-mode.json", JSON.stringify({ mode }));
        await putHomeFile(box.container, "/home/kiln/fake-result.json", result);
        return containerExec(box.container)(req);
      },
    },
    ...over,
  });
}
const nothingLeft = async (what: string): Promise<void> => {
  const ours = ["ps", "-aq", "--filter", `label=kiln.slot=${slot.key}`, "--filter", "label=kiln.role=eval"];
  assert.equal((await docker(ours)).trim(), "", `${what}: the eval container (it holds the key) is gone`);
  assert.equal((await docker(["volume", "ls", "-q", "--filter", `label=kiln.slot=${slot.key}`, "--filter", "label=kiln.role=eval-work"])).trim(), "", `${what}: no eval volume`);
};

test("agree and object, end to end in a real box: everything is removed", async () => {
  const before = cliRuns;
  const a = await go(answer("agree", []));
  assert.deepEqual([a.decision, a.objections, a.costUsd, a.cleanupFailed], ["agree", [], 0.01, false]);
  assert.equal(cliRuns, before + 1);
  await nothingLeft("agree");
  const o = await go(answer("object", ["AC 1 cannot be checked in a browser"]));
  assert.deepEqual([o.decision, o.objections], ["object", ["AC 1 cannot be checked in a browser"]]);
  await nothingLeft("object");
});

test("an answer that is not the schema is verdict_invalid (infra) with its cost, and the box is gone", async () => {
  for (const bad of [resultLine({ decision: "agree", objections: ["but"] }), resultLine({ decision: "object", objections: [] }), resultLine({ verdict: "accept" })]) {
    const e = await go(bad).then(() => assert.fail("must fail"), (x: unknown) => x);
    assert.ok(e instanceof EvaluateFailure, String(e));
    assert.deepEqual([e.code, e.class, e.costUsd], ["verdict_invalid", "infra", 0.01]);
    await nothingLeft("invalid answer");
  }
});

test("a reviewer that changes its checkout loses its answer (policy) and the box is removed", async () => {
  const e = await go(answer("agree", []), "edit").then(() => assert.fail("must fail"), (x: unknown) => x);
  assert.ok(e instanceof EvaluateFailure, String(e));
  assert.deepEqual([e.code, e.class], ["checkout_changed", "policy"]);
  await nothingLeft("checkout changed");
});

test("the same model as the planner is refused before any container exists", async () => {
  const before = cliRuns;
  const e = await go(answer("agree", []), "ok", { evaluator: { runtime: "claude", model: "claude-sonnet-4-5" } }).then(() => assert.fail("must fail"), (x: unknown) => x);
  assert.ok(e instanceof EvaluateFailure && e.code === "evaluator_same_as_implementer", String(e));
  assert.equal(cliRuns, before);
  await nothingLeft("same model");
});
