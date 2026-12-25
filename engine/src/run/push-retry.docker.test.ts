// #82: the first push of the final checkpoint fails (the remote hook declines it once). The head is in engine.git but not on the
// remote; the loop pushes that same head again within the infra limit instead of ending head_not_pushed, and does not spawn another agent.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { createClaudeRunner } from "../adapters/agent/index.ts";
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
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";

const sh = promisify(execFile);
const KEY = ["sk", "ant", "api03", "CANARY-push-retry-0123456789"].join("-");
const AGENT_PATH = "/work/tools/finish-agent.mjs";
const TASK = `task_id: "kret#1"\ntype: feature\ntitle: Five steps\nobjective: Do five steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
const PLAN = {
  task_id: "kret#1", definition_of_done: "Five files exist.",
  steps: [1, 2, 3, 4, 5].map((i) => ({ id: `plan#${i}`, title: `Step ${i}`, description: `Write src/step${i}.txt` })),
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step5.txt exists", step_ids: ["plan#5"] }],
};
const projectYaml = (remoteUrl: string): string => `kiln: 1
id: kret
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
    "tools/finish-agent.mjs": ["100755", readFileSync(new URL("./finish-agent.mjs", import.meta.url), "utf8")],
  });
  await sh("chmod", ["-R", "a+rX", t.dir, fixture.dir]);
  writeFileSync(join(t.dir, "task.yaml"), TASK);
  const hook = join(remote, "hooks", "pre-receive");
  mkdirSync(join(remote, "hooks"), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\nif [ ! -e "${hook}.seen" ]; then touch "${hook}.seen"; echo "try again later" >&2; exit 1; fi\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(t.dir, "plan.json"), JSON.stringify(PLAN));
  mkdirSync(join(t.dir, "kiln-home"), { recursive: true });
  await sh("chmod", ["a+rx", join(t.dir, "kiln-home")]);
}, { timeout: 25 * 60_000 });

after(async () => {
  try { rt?.close(); } catch { /* closed */ }
  await destroySlot("kret", slotId).catch(() => undefined);
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await fixture?.cleanup();
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

test("a push that the remote declines once is pushed again from engine.git: done, one infra retry, one agent run", async () => {
  rt = await openRuntime({
    taskFile: join(t.dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home: join(t.dir, "kiln-home"), planFile: join(t.dir, "plan.json"),
    env: { ANTHROPIC_API_KEY: KEY }, labels: t.labels, image: t.image, verifyImage, slotId,
  });
  rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: AGENT_PATH });
  rt.deps.evaluator = acceptingEvaluator();
  await recoverEngine(rt.deps);
  const end = await runTask(rt.deps);
  assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
  const task = rt.deps.store.getTask("kret#1")!;
  assert.equal(task.status, "PR_OPEN");
  assert.equal(task.infra, 1, "the declined push was one infra retry");
  assert.equal(task.runs, 2, "the head was pushed again, not rebuilt: one implement run and one evaluate run");
  const ref = "refs/heads/kiln/kret-1";
  const local = (await runGit(["rev-parse", ref], { gitDir: rt.deps.git.engineGit })).stdout.toString();
  assert.equal((await runGit(["rev-parse", ref], { gitDir: remote })).stdout.toString(), local, "the remote has the checkpointed head");
  assert.equal(rt.deps.store.getPushState("kret", ref).lastPushedSha, local.trim());
});
