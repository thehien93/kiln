import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { runGit } from "../../src/git/index.ts";
import { initBare } from "../../src/git/test-helpers.ts";
import { recoverEngine } from "../../src/run/recovery.ts";
import { openRuntime } from "../../src/run/runtime.ts";
import { acceptingEvaluator } from "../../src/run/test-kit.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import { ensureVerifyImage } from "../../src/verify/index.ts";
import { buildFixture } from "../../src/verify/test-fixture.ts";
import type { Fixture, FixtureFiles } from "../../src/verify/test-fixture.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { destroySlot } from "../../src/workspace/index.ts";
import { leftovers, setupTestEnv } from "../workspace/docker-helpers.ts";
import type { TestEnv } from "../workspace/docker-helpers.ts";

const sh = promisify(execFile);
const read = (name: string): string => readFileSync(new URL(name, import.meta.url), "utf8");

/** A model key shaped value that is not a key: the engine hands it to the agent, and it must never reach a repo. */
export const MODEL_KEY = ["sk", "ant", "api03", "CANARY-acceptance-0123456789"].join("-");
export const REF = "refs/heads/kiln/acc-1";
export const TASK_ID = "acc#1";

const TASK = `task_id: "${TASK_ID}"\ntype: feature\ntitle: Five steps\nobjective: Do five steps\nacceptance_criteria:\n  - First\n  - Last\nverification:\n  required: [V1]\nreadiness: ready\n`;
const PLAN = {
  task_id: TASK_ID, definition_of_done: "Five files exist.",
  steps: [1, 2, 3, 4, 5].map((i) => ({ id: `plan#${i}`, title: `Step ${i}`, description: `Write src/step${i}.txt` })),
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step5.txt exists", step_ids: ["plan#5"] }],
};

export type Options = {
  /** File name in this directory that becomes `tools/agent.mjs` in the product repo. */
  agent: string;
  /** Written to `tools/probe.json` in the repo: what the fake agent needs to know about the host (paths it must not reach). */
  probe?: (c: { dir: string; home: string; remote: string }) => Record<string, unknown>;
  /** `commands.healthcheck` of project.yaml. */
  healthcheck?: string;
  /** Test files the agent may need next to it. */
  extra?: FixtureFiles;
};

export type Acceptance = {
  t: TestEnv;
  fixture: Fixture;
  /** The bare repo the engine pushes to (a path: week 1 has no GitHub). */
  remote: string;
  home: string;
  /** Opens a new "process" over the same KILN_HOME, with the fake agent as the agent CLI. */
  open(): Promise<Runtime>;
  /** `git show <ref>:<path>` on the remote. */
  show(path: string, ref?: string): Promise<string>;
  /** Whether the remote has the ref. */
  hasRef(ref?: string): Promise<boolean>;
  teardown(): Promise<void>;
};

const projectYaml = (remote: string, healthcheck: string | undefined): string => `kiln: 1
id: acc
repo: { path: /x, remote: ${remote}, base_branch: main }
commands:
  setup: make -f Makefile setup
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: ${healthcheck ?? "make -f Makefile healthcheck"}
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

/** Image, verify image, a bare remote, and a product repo made from `kit/templates` with the fake agent committed into it. */
export async function setup(o: Options): Promise<Acceptance> {
  const t = await setupTestEnv();
  const slotId = t.newSlotId();
  const verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  const remote = await initBare(join(t.dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\n`;
  const home = join(t.dir, "kiln-home");
  const fixture = await buildFixture({
    ".kiln/project.yaml": projectYaml(remote, o.healthcheck), Makefile: makefile,
    "tools/agent.mjs": ["100755", read(o.agent)], "tools/agent-lib.mjs": read("agent-lib.mjs"),
    "tools/probe.json": JSON.stringify(o.probe?.({ dir: t.dir, home, remote }) ?? {}), ...o.extra,
  });
  await sh("chmod", ["-R", "a+rX", t.dir, fixture.dir]);
  mkdirSync(home, { recursive: true });
  await sh("chmod", ["a+rx", home]);
  writeFileSync(join(t.dir, "task.yaml"), TASK);
  writeFileSync(join(t.dir, "plan.json"), JSON.stringify(PLAN));
  const runtimes: Runtime[] = [];
  return {
    t, fixture, remote, home,
    async open() {
      const rt = await openRuntime({
        taskFile: join(t.dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home, planFile: join(t.dir, "plan.json"),
        env: { ANTHROPIC_API_KEY: MODEL_KEY }, labels: t.labels, image: t.image, verifyImage, slotId,
      });
      runtimes.push(rt);
      rt.deps.evaluator = acceptingEvaluator();
      await recoverEngine(rt.deps);
      const { createClaudeRunner } = await import("../../src/adapters/agent/index.ts");
      rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: "/work/tools/agent.mjs" });
      return rt;
    },
    async show(path, ref = REF) {
      return (await runGit(["show", `${ref}:${path}`], { gitDir: remote })).stdout.toString();
    },
    async hasRef(ref = REF) {
      return (await runGit(["rev-parse", "--verify", "--quiet", ref], { gitDir: remote, okExitCodes: [1] })).exitCode === 0;
    },
    async teardown() {
      for (const r of runtimes) {
        try { r.close(); } catch { /* closed by its test */ }
      }
      await destroySlot("acc", slotId).catch(() => undefined);
      await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
      await fixture.cleanup();
      await t.cleanup();
      assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
    },
  };
}
