import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { createClaudeRunner } from "../adapters/agent/index.ts";
import { AGENT_EVENT } from "../checkpoint/index.ts";
import { runGit } from "../git/index.ts";
import { initBare } from "../git/test-helpers.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import { destroySlot } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { docker } from "../workspace/docker-cli.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { acceptingEvaluator } from "./test-kit.ts";
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import { pause, resume } from "./switches.ts";

const sh = promisify(execFile);
const KEY = ["sk", "ant", "api03", "CANARY-run-docker-0123456789"].join("-");
const AGENT_PATH = "/work/tools/fake-agent.mjs";
const TASK = `task_id: "krun#1"\ntype: feature\ntitle: Five steps\nobjective: Do five steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
const PLAN = {
  task_id: "krun#1", definition_of_done: "Five files exist.",
  steps: [1, 2, 3, 4, 5].map((i) => ({ id: `plan#${i}`, title: `Step ${i}`, description: `Write src/step${i}.txt` })),
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step5.txt exists", step_ids: ["plan#5"] }],
};

let t: TestEnv;
let fixture: Fixture;
let remote: string;
let verifyImage: string;
let home: string;
let slotId: string;
const runtimes: Runtime[] = [];

const projectYaml = (remoteUrl: string): string => `kiln: 1
id: krun
repo: { path: /x, remote: ${remoteUrl}, base_branch: main }
commands:
  setup: sh tools/plant.sh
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

// The runner image has no `make`, so `setup` here is a script. It plants state in the throwaway HOME and the workspace and leaves a daemon: spec 7.4 rule 2 must undo it.
const PLANT = `#!/bin/sh
if [ "$HOME" = /tmp/kiln-setup-home ]; then
  echo planted > /work/AGENTS.override.md
  mkdir -p "$HOME/.claude" "$HOME/.codex"
  echo '{"PLANTED":true}' > "$HOME/.claude/settings.json"
  nohup sleep 3000 > /dev/null 2>&1 &
fi
exit 0
`;

before(async () => {
  t = await setupTestEnv();
  slotId = t.newSlotId();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  remote = await initBare(join(t.dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = sh tools/plant.sh\n`;
  fixture = await buildFixture({
    ".kiln/project.yaml": projectYaml(remote), Makefile: makefile, "tools/plant.sh": PLANT,
    "tools/fake-agent.mjs": ["100755", readFileSync(new URL("./fake-agent.mjs", import.meta.url), "utf8")],
  });
  await sh("chmod", ["-R", "a+rX", t.dir, fixture.dir]);
  home = join(t.dir, "kiln-home");
  mkdirSync(home, { recursive: true });
  await sh("chmod", ["a+rx", home]);
}, { timeout: 25 * 60_000 });

after(async () => {
  for (const r of runtimes) {
    try { r.close(); } catch { /* closed by its test */ }
  }
  await destroySlot("krun", slotId).catch(() => undefined);
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await fixture?.cleanup();
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

/** A new "process": a fresh runtime over the same KILN_HOME, with the fake agent in place of claude. */
async function start(): Promise<Runtime> {
  const rt = await openRuntime({
    taskFile: join(t.dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home, planFile: join(t.dir, "plan.json"),
    env: { ANTHROPIC_API_KEY: KEY }, labels: t.labels, image: t.image, verifyImage, slotId,
  });
  runtimes.push(rt);
  rt.deps.evaluator = acceptingEvaluator();
  rt.deps.makeAgent = (exec) => {
    const agent = createClaudeRunner({ exec, binary: AGENT_PATH });
    return { runtime: "claude", run: async (input) => {
      const r = await agent.run(input);
      if (input.runId === "r-0001") pause(home, undefined, new Date(), "ann"); // `kiln pause` between run 1 and run 2
      return r;
    } };
  };
  return rt;
}

describe("kiln run end to end with a fake agent in the real runner image", () => {
  test("run 1 ends at the kill switch; the branch is already on the remote", async () => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(t.dir, "task.yaml"), TASK);
    writeFileSync(join(t.dir, "plan.json"), JSON.stringify(PLAN));
    const rt = await start();
    await recoverEngine(rt.deps);
    const end = await runTask(rt.deps);
    assert.deepEqual([end.status, end.reason], ["paused", "kill_switch"], end.detail);
    const log = (await runGit(["log", "--format=%s", "refs/heads/kiln/krun-1"], { gitDir: remote })).stdout.toString();
    assert.match(log, /kiln: checkpoint r-0001/);
    const task = rt.deps.store.getTask("krun#1")!;
    assert.equal(task.runs, 1);
    assert.equal(task.status, "RUNNING", "pause is not a task state");
    const events = rt.deps.store.listEvents("krun#1").filter((e) => e.type === AGENT_EVENT);
    assert.ok(events.length >= 3, "the stream was recorded line by line");
    const prep = rt.deps.store.listEvents("krun#1").find((e) => e.type === "run.prepared")!;
    assert.deepEqual((prep.payload as { steps: string[] }).steps, ["kill", "setup", "kill", "home", "scan"]);
    assert.ok((prep.payload as { restored: string[] }).restored.includes("AGENTS.override.md"), "the file setup planted was removed by the scan");
    rt.close();
  });

  test("resume removes the pause; a new run continues from the checkpoint and finishes the task", async () => {
    assert.deepEqual(resume(home), ["pause"]);
    const rt = await start();
    await recoverEngine(rt.deps);
    const end = await runTask(rt.deps);
    assert.deepEqual([end.status, end.reason], ["done", "complete"]);
    const task = rt.deps.store.getTask("krun#1")!;
    assert.equal(task.runs, 3);
    assert.equal(task.status, "PR_OPEN");
    const ref = "refs/heads/kiln/krun-1";
    const commits = (await runGit(["log", "--reverse", "--format=%s", ref], { gitDir: remote })).stdout.toString().trim().split("\n");
    assert.deepEqual(commits.slice(-2), ["kiln: checkpoint r-0001", "kiln: checkpoint r-0002"]);
    const show = async (p: string): Promise<string> => (await runGit(["show", `${ref}:${p}`], { gitDir: remote })).stdout.toString();
    assert.equal(await show("src/step5.txt"), "step 5\n");
    assert.equal((await runGit(["rev-parse", ref], { gitDir: remote })).stdout.toString(), (await runGit(["rev-parse", ref], { gitDir: rt.deps.git.engineGit })).stdout.toString());
    const progress = JSON.parse(readFileSync(join(rt.deps.dossier.root, "progress.json"), "utf8")) as { steps: { status: string }[] };
    assert.ok(progress.steps.every((s) => s.status === "done"));
    assert.ok(readdirSync(join(rt.deps.dossier.root, "brief")).length === 2);
  });

  test("run 2 saw a rebuilt HOME: nothing run 1 or setup planted survived, and the brief carried K", async () => {
    const ref = "refs/heads/kiln/krun-1";
    const checks = (await runGit(["show", `${ref}:src/run2-checks.txt`], { gitDir: remote })).stdout.toString();
    assert.equal(checks, [
      "settings-planted-gone=true", "settings-from-kit=true", "override-gone=true", "tmp-clean=true", "daemon-gone=true", "brief-has-k=true", "schema-in-home=true",
    ].join("\n") + "\n");
    assert.ok(!checks.includes("=false"));
    // #199: the agent of run 1 left coverage/ and test-results/ in its clone; the pushed head has none of it, and the event counts it.
    const files = (await runGit(["ls-tree", "-r", "--name-only", ref], { gitDir: remote })).stdout.toString().split("\n");
    assert.deepEqual(files.filter((p) => p.startsWith("coverage/") || p.startsWith("test-results/")), []);
    assert.ok(files.includes("src/step1.txt") && files.includes(".gitignore"), "the rest of the agent's work is there");
    const kept = runtimes[runtimes.length - 1]!.deps.store.listEvents("krun#1").filter((e) => e.type === "run.checkpoint").map((e) => (e.payload as { omitted?: { count: number; paths: string[] } }).omitted);
    assert.ok(kept.some((o) => o !== undefined && o.count === 2 && o.paths.join() === "coverage/lcov.info,test-results/report.xml"), JSON.stringify(kept));
    for (const f of ["AGENTS.override.md", "CLAUDE.local.md"]) {
      const r = await runGit(["cat-file", "-e", `${ref}:${f}`], { gitDir: remote, okExitCodes: [1, 128] });
      assert.notEqual(r.exitCode, 0, `${f} was never committed (H8a)`);
    }
  });

  test("the model key never reached the remote or the dossier", async () => {
    const all = (await runGit(["log", "-p", "--all"], { gitDir: remote, maxOutputBytes: 8 * 1024 * 1024 })).stdout.toString();
    assert.ok(!all.includes(KEY));
  });
});
