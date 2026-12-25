// #74: a task with no contract and no --plan runs a planner in the real runner image, freezes its plan, throws away what the
// planner wrote, and goes on to the implement run. The fake planner writes a file; it must never reach a checkpoint.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { createClaudeRunner } from "../adapters/agent/index.ts";
import { readPlan } from "../dossier/index.ts";
import { runGit } from "../git/index.ts";
import { initBare } from "../git/test-helpers.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { destroySlot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { acceptingEvaluator } from "./test-kit.ts";
import { PLAN_CHANGED_EVENT } from "./plan-stage.ts";
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";

const sh = promisify(execFile);
const KEY = ["sk", "ant", "api03", "CANARY-plan-docker-0123456789"].join("-");
const AGENT_PATH = "/work/tools/plan-agent.mjs";
const TASK = `task_id: "kpln#1"\ntype: feature\ntitle: Three steps\nobjective: Do three steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
const projectYaml = (remoteUrl: string): string => `kiln: 1
id: kpln
repo: { path: /x, remote: ${remoteUrl}, base_branch: main }
commands:
  setup: sh tools/noop.sh
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: make -f Makefile healthcheck
  verify: scripts/verify
workspace:
  ports: { app: 3000 }
  writable_paths: [.cache, coverage, test-results]
  dependency_paths: [node_modules]
agents:
  implement: { runtime: claude, model: claude-sonnet-4-5 }
  evaluate: { runtime: claude, model: claude-opus-4-5 }
  plan: { runtime: claude, model: claude-sonnet-4-5 }
limits: { max_attempts: 3, max_runs: 12, max_infra_retries: 2, stage_timeout_min: 5, run_budget_usd: 1, task_budget_usd: 20 }
knowledge: { index: AGENTS.md }
`;

let t: TestEnv;
let fixture: Fixture;
let remote: string;
let verifyImage: string;
let slotId: string;
let rt: Runtime | undefined;

before(async () => {
  t = await setupTestEnv();
  slotId = t.newSlotId();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  remote = await initBare(join(t.dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\n`;
  fixture = await buildFixture({
    ".kiln/project.yaml": projectYaml(remote), Makefile: makefile, "tools/noop.sh": "#!/bin/sh\nexit 0\n",
    "tools/plan-agent.mjs": ["100755", readFileSync(new URL("./plan-agent.mjs", import.meta.url), "utf8")],
  });
  await sh("chmod", ["-R", "a+rX", t.dir, fixture.dir]);
  writeFileSync(join(t.dir, "task.yaml"), TASK);
  mkdirSync(join(t.dir, "kiln-home"), { recursive: true });
  await sh("chmod", ["a+rx", join(t.dir, "kiln-home")]);
}, { timeout: 25 * 60_000 });

after(async () => {
  try { rt?.close(); } catch { /* closed */ }
  await destroySlot("kpln", slotId).catch(() => undefined);
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await fixture?.cleanup();
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

test("no contract and no --plan: a planner run, then the implement run; the file the planner wrote never reaches the branch", async () => {
  rt = await openRuntime({
    taskFile: join(t.dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home: join(t.dir, "kiln-home"),
    env: { ANTHROPIC_API_KEY: KEY }, labels: t.labels, image: t.image, verifyImage, slotId,
  });
  rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: AGENT_PATH });
  rt.deps.evaluator = acceptingEvaluator();
  await recoverEngine(rt.deps);
  const end = await runTask(rt.deps);
  assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
  assert.equal(readPlan(rt.deps.dossier)?.steps.length, 3);
  const task = rt.deps.store.getTask("kpln#1")!;
  assert.equal(task.runs, 4);
  assert.equal(task.attempts, 0, "the plan arrived through the plan schema on the first try");

  const ref = "refs/heads/kiln/kpln-1";
  const log = (await runGit(["log", "--format=%s", ref], { gitDir: remote })).stdout.toString();
  assert.match(log, /kiln: checkpoint r-0003/);
  assert.doesNotMatch(log, /r-0001/, "the plan run was not checkpointed");
  const tree = (await runGit(["ls-tree", "-r", "--name-only", ref], { gitDir: remote })).stdout.toString().split("\n");
  assert.ok(tree.includes("src/step3.txt"));
  assert.ok(!tree.includes("planner-wrote.txt"), "the planner's file was discarded");

  const warn = rt.deps.store.listEvents("kpln#1").filter((e) => e.type === PLAN_CHANGED_EVENT);
  assert.equal(warn.length, 1);
  assert.deepEqual((warn[0]!.payload as { files: string[] }).files, ["planner-wrote.txt"]);
  const all = (await runGit(["log", "-p", "--all"], { gitDir: remote, maxOutputBytes: 8 * 1024 * 1024 })).stdout.toString();
  assert.ok(!all.includes(KEY));
});
