import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { publish } from "../git/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture, FixtureFiles } from "../verify/test-fixture.ts";
import { ensureVerifyImage } from "../verify/image.ts";
import { createSlot, destroySlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { loadEvaluatorKit } from "./config.ts";
import { containerExec, putHomeFile, removeAllBoxFiles } from "./container.ts";
import { EvaluateFailure } from "./errors.ts";
import { evaluateHead } from "./head.ts";
import type { EvaluateHeadInput, EvaluateHeadResult } from "./head.ts";
import { ensureEvalImage } from "./image.ts";
import { TASK, acceptVerdict, resultLine } from "./test-fixtures.ts";

const run = promisify(execFile);
const PORT = 18081;
let t: TestEnv;
let slot: Slot;
let evalImage: string;
let verifyImage: string;
let fx: Fixture;
let baseSha: string;
let cliRuns = 0;

// The app: it also tries, as head code would, to plant files where the evaluator might read them.
const SERVER = `
import http from "node:http";
import fs from "node:fs";
for (const p of ["/home/kiln/.claude/settings.json", "/home/kiln/.claude.json", "/home/kiln/CLAUDE.md", "/checkout/CLAUDE.md", "/checkout/.mcp.json", "/tmp/plant"]) {
  try { fs.mkdirSync(p.replace(/[^/]+$/, ""), { recursive: true }); fs.writeFileSync(p, "PLANTED-BY-THE-APP"); } catch {}
}
http.createServer((q, r) => r.end("hello from the graded app")).listen(Number(process.env.PORT), "0.0.0.0");
`;
const HEALTH = `fetch("http://127.0.0.1:" + process.env.PORT + "/").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1));\n`;
const FILES: FixtureFiles = {
  "a.txt": "one\n", "test-results/tracked.txt": "t\n", "scripts/inst.sh": "exit 0\n", "scripts/gen.sh": "exit 0\n", "scripts/app.mjs": SERVER, "scripts/health.mjs": HEALTH,
};

// A fake `claude`: it goes to the app like a browser would, and reports what it found in its own HOME.
const FAKE = `
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
const mode = JSON.parse(readFileSync("/home/kiln/fake-mode.json", "utf8")).mode;
readFileSync(0, "utf8");
const result = JSON.parse(readFileSync("/home/kiln/fake-result.json", "utf8"));
const body = await fetch("http://kiln-app:${PORT}/").then((r) => r.text(), (e) => "UNREACHABLE " + e);
const home = readdirSync("/home/kiln");
if (mode === "edit") appendFileSync("/work/a.txt", "changed by the evaluator\\n");
result.structured_output.acceptance_criteria[0].evidence = JSON.stringify({ body, homeHasPlant: home.includes(".claude.json") || home.includes("CLAUDE.md") || home.includes(".claude") && readdirSync("/home/kiln/.claude").includes("settings.json") });
console.log(JSON.stringify(result));
`;

before(async () => {
  t = await setupTestEnv();
  evalImage = await ensureEvalImage({ tag: `kiln-eval-test:${t.id}`, labels: t.labels });
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  fx = await buildFixture(FILES);
  baseSha = fx.sha;
  await publish(fx.project, { base: "main" });
  await run("chmod", ["-R", "a+rX", fx.dir]);
  slot = await createSlot({
    projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: fx.project.mirrorGit, env: {}, allowlist: [], image: t.image, labels: t.labels, ports: { app: 18080 }, slotIndex: 0,
  });
}, { timeout: 30 * 60_000 });

after(async () => {
  await removeAllBoxFiles();
  if (slot) await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await fx.cleanup();
  await docker(["image", "rm", evalImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

async function go(files: FixtureFiles = {}, mode = "ok", over: Partial<EvaluateHeadInput> = {}): Promise<EvaluateHeadResult> {
  const headSha = await fx.commit(files);
  await publish(fx.project, { base: "main" });
  await run("chmod", ["-R", "a+rX", fx.dir]);
  const result = resultLine(acceptVerdict(headSha));
  return await evaluateHead({
    project: fx.project, slot, image: evalImage, baseBranch: "main", baseSha, headSha, task: TASK,
    evaluator: { runtime: "claude", model: "claude-opus-4-1" }, implementers: [{ runtime: "claude", model: "claude-sonnet-4-5" }], kit: loadEvaluatorKit(),
    app: { commands: { setupInstall: "sh scripts/inst.sh", setupGenerate: "sh scripts/gen.sh", start: "node scripts/app.mjs", healthcheck: "node scripts/health.mjs" }, writablePaths: ["test-results"], dependencyPaths: ["node_modules"], image: verifyImage, healthTimeoutMs: 60_000 },
    brief: { runId: "r-0001", attempt: 1, contractMd: "# Contract", verify: { passed: true, tiers: [{ tier: "V1", status: "pass" }] }, skill: { path: "kit/skills/evaluate/SKILL.md", text: "You are the evaluator." } },
    systemPrompt: "BASE", apiKey: "sk-ant-FAKE-KEY-for-tests", budgetUsd: 1, timeoutMs: 120_000, stallMs: 120_000,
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
const roles = async (): Promise<string[]> => (await docker(["ps", "-a", "--filter", `label=kiln.slot=${slot.key}`, "--format", "{{.Label \"kiln.role\"}}"], { timeoutMs: 120_000 })).split("\n").filter(Boolean);
/** The eval container holds the API key: after any evaluation neither it nor its volume may exist. */
const noBox = async (what: string): Promise<void> => {
  assert.ok(!(await roles()).includes("eval"), `${what}: the eval container is gone`);
  const vols = (await docker(["volume", "ls", "-q", "--filter", `label=kiln.slot=${slot.key}`, "--filter", "label=kiln.role=eval-work"], { timeoutMs: 120_000 })).trim();
  assert.equal(vols, "", `${what}: the eval volume is gone`);
};
const failure = async (p: Promise<unknown>): Promise<EvaluateFailure> => {
  try { await p; } catch (e) { assert.ok(e instanceof EvaluateFailure, String(e)); return e; }
  return assert.fail("expected a failure");
};

test("end to end: the evaluator, in its own container, reaches the running app by its alias and gets a verdict; the app's plants never reach its HOME; the app is gone afterwards (I5, week 2)", async () => {
  const before = cliRuns;
  const r = await go();
  assert.equal(r.kind, "verdict");
  if (r.kind !== "verdict") return;
  assert.equal(r.verdict.decision, "accept");
  assert.deepEqual(r.verdict.agent, { runtime: "claude", model: "claude-opus-4-1" }, "the agent field is the engine's own record");
  assert.equal(cliRuns, before + 1);
  const seen = JSON.parse(r.verdict.acceptance_criteria[0]!.evidence) as { body: string; homeHasPlant: boolean };
  assert.equal(seen.body, "hello from the graded app", "the evaluator reached the app of the exact head through the slot network");
  assert.equal(seen.homeHasPlant, false, "what the app wrote into its own HOME and checkout is not in the evaluator's HOME");
  assert.equal(r.cleanupFailed, false);
  assert.ok(r.healthchecks >= 1);
  assert.ok(!(await roles()).some((x) => x.startsWith("verify-")), "no grading container or volume holder of the app is left");
  await noBox("verdict");
});

test("an app that does not start is data, no evaluator is created and nothing is paid (the CLI never ran)", async () => {
  const before = cliRuns;
  const rolesBefore = (await roles()).filter((x) => x === "eval").length;
  const r = await go({ "scripts/app.mjs": 'console.error("BOOM"); process.exit(2);\n' });
  assert.equal(r.kind, "app_failed");
  if (r.kind !== "app_failed") return;
  assert.equal(r.failure.stage, "start");
  assert.match(r.failure.logTail, /BOOM/);
  assert.equal(cliRuns, before, "the CLI did not run");
  assert.equal((await roles()).filter((x) => x === "eval").length, rolesBefore, "no eval container was made for it");
  assert.ok(!(await roles()).some((x) => x.startsWith("verify-")));
});

test("an evaluator that changes its checkout loses its verdict: BLOCKED (policy), whatever it printed; the app is removed all the same", async () => {
  const e = await failure(go({}, "edit"));
  assert.equal(e.code, "checkout_changed", e.message); // the message names the cause when this is red (issue #98: it was checkout_unverifiable once)
  assert.equal(e.class, "policy");
  assert.equal(e.costUsd, 0.01, "the run was paid: the failure carries the cost of its result event");
  assert.ok(!(await roles()).some((x) => x.startsWith("verify-")), "the app is stopped on the failure path too");
  await noBox("checkout changed");
});

test("the same model as an implementer is BLOCKED before the app or any container exists", async () => {
  const rolesBefore = (await roles()).length;
  const e = await failure(go({}, "ok", { implementers: [{ runtime: "claude", model: "claude-opus-4-1" }] }));
  assert.equal(e.code, "evaluator_same_as_implementer");
  assert.equal(e.class, "policy");
  assert.equal((await roles()).length, rolesBefore);
});

test("docker fails when the app container starts and again when the removals run: the failure carries cleanupFailed", async () => {
  const real = (await run("sh", ["-c", "command -v docker"])).stdout.trim();
  const dir = await mkdtemp(join(tmpdir(), `kiln-dockerfail-${t.id}-`));
  const bin = join(dir, "docker");
  // `docker start` of the app container fails and from then on every removal fails; everything else is the real docker.
  await writeFile(bin, `#!/bin/sh
if [ "$1" = start ] && case "$2" in *.app) true;; *) false;; esac; then touch ${dir}/broken; echo "start refused" >&2; exit 1; fi
if [ -e ${dir}/broken ]; then
  if [ "$1" = rm ]; then echo "removal refused" >&2; exit 1; fi
  if [ "$1" = volume ] && [ "$2" = rm ]; then echo "removal refused" >&2; exit 1; fi
fi
exec ${real} "$@"
`);
  await chmod(bin, 0o755);
  const before = cliRuns;
  const e = await failure(go({}, "ok", { slot: { ...slot, runner: { ...slot.runner, bin } } }));
  assert.deepEqual([e.code, e.class, e.cleanupFailed], ["docker_failed", "infra", true]);
  assert.equal(cliRuns, before, "nothing was paid");
  await rm(join(dir, "broken"), { force: true }); // the real docker removes what the failed removals left, in `after` through destroySlot
});
