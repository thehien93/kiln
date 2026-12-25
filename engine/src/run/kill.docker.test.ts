import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { createClaudeRunner } from "../adapters/agent/index.ts";
import { AGENT_EVENT } from "../checkpoint/index.ts";
import { readAllHandoffs } from "../dossier/index.ts";
import { runGit } from "../git/index.ts";
import { initBare } from "../git/test-helpers.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { docker } from "../workspace/docker-cli.ts";
import { destroySlot } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { acceptingEvaluator } from "./test-kit.ts";
import { openRuntime } from "./runtime.ts";

const sh = promisify(execFile);
const child = fileURLToPath(new URL("./kill-child.ts", import.meta.url));
const KEY = ["sk", "ant", "api03", "CANARY-kill-0123456789"].join("-");
const TASK = `task_id: "krun#1"\ntype: feature\ntitle: Five steps\nobjective: Do five steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
const PLAN = {
  task_id: "krun#1", definition_of_done: "Five files exist.",
  steps: [1, 2, 3, 4, 5].map((i) => ({ id: `plan#${i}`, title: `Step ${i}`, description: `Write src/step${i}.txt` })),
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step5.txt exists", step_ids: ["plan#5"] }],
};
const projectYaml = (remote: string): string => `kiln: 1
id: krun
repo: { path: /x, remote: ${remote}, base_branch: main }
commands:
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
limits: { max_attempts: 3, max_runs: 12, max_infra_retries: 3, stage_timeout_min: 5, run_budget_usd: 1, task_budget_usd: 20 }
knowledge: { index: AGENTS.md }
`;

let t: TestEnv;
let fixture: Fixture;
let remote: string;
let verifyImage: string;
let home: string;
let slotId: string;

before(async () => {
  t = await setupTestEnv();
  slotId = t.newSlotId();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  remote = await initBare(join(t.dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\n`;
  fixture = await buildFixture({
    ".kiln/project.yaml": projectYaml(remote), Makefile: makefile,
    "tools/agent.mjs": ["100755", readFileSync(new URL("./kill-agent.mjs", import.meta.url), "utf8")],
  });
  await sh("chmod", ["-R", "a+rX", t.dir, fixture.dir]);
  home = join(t.dir, "kiln-home");
  mkdirSync(home, { recursive: true });
  await sh("chmod", ["a+rx", home]);
  writeFileSync(join(t.dir, "task.yaml"), TASK);
  writeFileSync(join(t.dir, "plan.json"), JSON.stringify(PLAN));
}, { timeout: 25 * 60_000 });

after(async () => {
  await destroySlot("krun", slotId).catch(() => undefined);
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await fixture?.cleanup();
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const options = () => ({ taskFile: join(t.dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home, planFile: join(t.dir, "plan.json"), labels: t.labels, image: t.image, verifyImage, slotId });

function agentEvents(): number {
  try {
    const db = new DatabaseSync(join(home, "kiln.sqlite"), { readOnly: true });
    const n = (db.prepare("select count(*) as c from events where type = 'agent.event'").get() as { c: number }).c;
    db.close();
    return n;
  } catch {
    return 0;
  }
}

test("SIGKILL of the real engine process in the middle of a run: running again continues from the wip-crash checkpoint to done", { timeout: 20 * 60_000 }, async () => {
  const proc = spawn(process.execPath, [child], { env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", KILL_OPTS: JSON.stringify(options()) }, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  proc.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  const started = Date.now();
  while (agentEvents() < 2) {
    if (Date.now() - started > 10 * 60_000) throw new Error(`the agent never started: ${out}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  proc.kill("SIGKILL");
  await new Promise((r) => proc.on("exit", r));
  assert.equal(out.includes("END"), false, "the first process did not finish");

  const rt = await openRuntime({ ...options(), env: { ANTHROPIC_API_KEY: KEY } });
  try {
    rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: "/work/tools/agent.mjs" });
    rt.deps.evaluator = acceptingEvaluator();
    // As if the recorder had missed it: the recovery of the real runtime must mask the key that it puts in the crash handoff.
    rt.deps.store.appendEvent({ taskId: "krun#1", runId: rt.deps.store.listOpenRuns()[0]!.id, type: AGENT_EVENT, payload: `leak ${KEY}` });
    await recoverEngine(rt.deps);
    const end = await runTask(rt.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    const runs = rt.deps.store.listRuns("krun#1");
    assert.equal(runs.length, 3, "recovery closed run 1; the rerun made an implement run and an evaluate run");
    assert.deepEqual(runs.map((r) => r.outcome), ["crashed", "finished", "accept"]);
    assert.equal(rt.deps.store.getTask("krun#1")!.infra, 1, "the crash counted once as infra");
    const ref = "refs/heads/kiln/krun-1";
    const log = (await runGit(["log", "--reverse", "--format=%H %s%n%b", ref], { gitDir: remote })).stdout.toString();
    assert.match(log, /kiln: checkpoint r-0001[\s\S]*Kiln-Step: wip-crash[\s\S]*kiln: checkpoint r-0002/);
    const wip = /^([0-9a-f]{40}) kiln: checkpoint r-0001$/m.exec(log)![1]!;
    assert.equal((await runGit(["show", `${wip}:src/step1.txt`], { gitDir: remote })).stdout.toString(), "step 1\n", "run 1's work was committed by recovery");
    const crash = readAllHandoffs(rt.deps.dossier).find((h) => h.handoff.run_id === "r-0001")!.handoff;
    assert.equal(crash.status, "partial");
    assert.match(crash.notes.join("\n"), /leak \[redacted\]/);
    assert.ok(!JSON.stringify(crash).includes("CANARY"), "the model key is not in the crash handoff");
    assert.equal((await runGit(["rev-parse", ref], { gitDir: remote })).stdout.toString(), (await runGit(["rev-parse", ref], { gitDir: rt.deps.git.engineGit })).stdout.toString());
  } finally {
    rt.close();
  }
});
