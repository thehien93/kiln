import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { createClaudeRunner } from "../adapters/agent/index.ts";
import { runGit, taskBranch } from "../git/index.ts";
import { initBare } from "../git/test-helpers.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { buildFixture, passingChecks } from "../verify/test-fixture.ts";
import type { FixtureFiles } from "../verify/test-fixture.ts";
import { docker } from "../workspace/docker-cli.ts";
import { destroySlot } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import type { DockerWorkspace } from "./docker-workspace.ts";
import type { Workspace } from "./types.ts";
import type { Slot } from "../workspace/index.ts";
import { VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { openRuntime } from "./runtime.ts";
import { verdictOf } from "./test-kit.ts";
import type { EvaluatorPort } from "./types.ts";

// workspace.services: [postgres] through the real entry (#178, spec 2 and 7.4 I11): `openRuntime` + `runTask` with real containers. The
// project asks for postgres; the agent gets the database of its slot; the grading run gets a database of its own, copied from the clean
// template, so what the agent wrote into its database never reaches it; everything is gone when the task is over.
const sh = promisify(execFile);
const PROJECT = "sv";
const TAINT = "agent_wrote_this";
const REACH = "const s=require('net').connect(5432,'db');s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),5000)";
// The verify command: its DATABASE_URL names a run database and a run role (not the agent's), it reaches the db alias, and it lives long
// enough for the test to look at the databases of the cluster while it runs.
const V3 = `case "$DATABASE_URL" in postgres://u_run_*@db:5432/run_*) ;; *) echo "DATABASE_URL=$DATABASE_URL"; exit 1;; esac; node -e "${REACH}" && sleep 25`;

const projectYaml = (remote: string, services: string): string => `kiln: 1
id: ${PROJECT}
repo: { path: /x, remote: ${remote}, base_branch: main }
commands:
  setup: make -f Makefile setup
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: make -f Makefile healthcheck
  verify: scripts/verify
workspace:
  ports: { app: 3000 }
  writable_paths: [.cache, coverage, test-results]
  dependency_paths: [node_modules]${services}
agents:
  implement: { runtime: claude, model: claude-sonnet-4-5 }
  evaluate: { runtime: claude, model: claude-opus-4-5 }
  plan: { runtime: claude, model: claude-sonnet-4-5 }
limits: { max_attempts: 1, max_runs: 8, max_infra_retries: 1, stage_timeout_min: 10, run_budget_usd: 1, task_budget_usd: 20 }
knowledge: { index: AGENTS.md }
`;
const PLAN = (id: string): object => ({
  task_id: id, definition_of_done: "src/step1.txt exists.", steps: [{ id: "plan#1", title: "Step 1", description: "Write src/step1.txt" }],
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step1.txt exists", step_ids: ["plan#1"] }],
});
const taskYaml = (id: string): string => `task_id: "${id}"\ntype: feature\ntitle: One step\nobjective: Do one step\nacceptance_criteria:\n  - First\n  - Second\nverification:\n  required: [V1]\nreadiness: ready\n`;

// The agent writes what it sees of its database (the name and the role, never the password) into the branch.
const agentSource = `#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const brief = readFileSync(0, "utf8");
const runId = /Run (r-\\d{4}), stage (\\w+)/.exec(brief)?.[1] ?? "r-0000";
const taskId = /task_id: (\\S+)/.exec(brief)?.[1] ?? "none#0";
mkdirSync("/work/src", { recursive: true });
writeFileSync("/work/src/step1.txt", "step 1\\n");
const u = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : undefined;
writeFileSync("/work/src/seen.txt", u ? u.username + " " + u.hostname + " " + u.pathname + "\\n" : "no database\\n");
const sid = "00000000-0000-4000-8000-000000000001";
const out = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
out({ type: "system", subtype: "init", session_id: sid });
out({ type: "result", subtype: "success", is_error: false, session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, structured_output: {
  task_id: taskId, run_id: runId, stage: "implement", attempt: 1, agent: { runtime: "claude", model: "fake-model" }, status: "done", summary: "done", completed_steps: ["plan#1"], next_steps: [],
  files_touched: [], decisions: [], dead_ends: [], notes: [], open_questions: [], blocker: null, verify_ref: null, context_pointers: [] } });
`;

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

/** The slot that `openRuntime` made lazily: the workspace of the runtime is the docker one. */
async function slotOf(ws: Workspace): Promise<Slot> {
  if (!isDockerWorkspace(ws)) throw new Error("the runtime did not make a docker workspace");
  return await ws.slotHandle();
}
const isDockerWorkspace = (ws: Workspace): ws is DockerWorkspace => "slotHandle" in ws;

const psql = async (container: string, db: string, text: string): Promise<string> =>
  (await docker(["exec", container, "psql", "-X", "-A", "-t", "-U", "postgres", "-d", db, "-c", text], { timeoutMs: 60_000 })).trim();

async function start(n: number, services: string) {
  const id = `${PROJECT}#${n}`;
  const dir = join(t.dir, `case-${n}`);
  mkdirSync(dir, { recursive: true });
  const remote = await initBare(join(dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\n`;
  const checks = { ...passingChecks(), tiers: { ...(passingChecks()["tiers"] as object), V3: { commands: [["sh", "-c", V3]] } } };
  const fixture = await buildFixture({ ".kiln/project.yaml": projectYaml(remote, services), Makefile: makefile, "tools/agent.mjs": ["100755", agentSource] }, checks);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(dir, "task.yaml"), taskYaml(id));
  writeFileSync(join(dir, "plan.json"), JSON.stringify(PLAN(id)));
  await sh("chmod", ["-R", "a+rX", dir, fixture.dir]);
  await sh("chmod", ["a+rx", home]);
  const slotId = t.newSlotId();
  const rt = await openRuntime({
    taskFile: join(dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home, planFile: join(dir, "plan.json"),
    env: { ANTHROPIC_API_KEY: ["sk", "ant", "api03", "CANARY-services-0123456789"].join("-") }, labels: t.labels, image: t.image, verifyImage, slotId,
  });
  let evaluated = 0;
  const evaluator: EvaluatorPort = {
    identity: { runtime: "codex", model: "gpt-5" },
    evaluate: async (req) => { evaluated++; return { kind: "verdict", verdict: verdictOf(req.headSha, "accept"), healthchecks: 1, cleanupFailed: false }; },
    reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }),
  };
  rt.deps.evaluator = evaluator;
  await recoverEngine(rt.deps);
  rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: "/work/tools/agent.mjs" });
  const finish = async (): Promise<void> => {
    try { rt.close(); } catch { /* closed */ }
    await destroySlot(PROJECT, slotId).catch(() => undefined);
    await fixture.cleanup();
  };
  return { id, rt, fixture, evaluated: () => evaluated, finish };
}

describe("workspace.services: [postgres] in the loop", () => {
  test("the agent has the database of its slot, the grading run has a clean database of its own, and everything is gone at the end", { timeout: 20 * 60_000 }, async () => {
    const c = await start(1, "\n  services: [postgres]");
    try {
      const slot = await slotOf(c.rt.deps.workspace);
      assert.ok(slot !== undefined);
      // What the agent could do with its own database: write into it. The host stands in as the superuser the agent's role is not.
      await psql(slot.db.name, "runner", `CREATE TABLE ${TAINT} (v int); INSERT INTO ${TAINT} VALUES (1)`);
      const ending = runTask(c.rt.deps);
      let seenRunDb: string | undefined;
      let tainted: string | undefined;
      let kept: string | undefined;
      for (let i = 0; i < 600 && seenRunDb === undefined; i++) {
        const dbs = (await psql(slot.db.name, "postgres", "select datname from pg_database where datname like 'run\\_%' and datname <> 'runner'").catch(() => "")).split("\n").filter(Boolean);
        if (dbs[0] !== undefined) {
          seenRunDb = dbs[0];
          tainted = await psql(slot.db.name, seenRunDb, `select count(*) from information_schema.tables where table_name = '${TAINT}'`);
          kept = await psql(slot.db.name, "runner", `select count(*) from ${TAINT}`);
        } else await new Promise((r) => setTimeout(r, 500));
      }
      const end = await ending;
      assert.ok(seenRunDb !== undefined, "the grading run had a database while it ran");
      assert.equal(tainted, "0", "what the agent wrote into its own database is not in the database of the grading run");
      assert.equal(kept, "1", "control: the agent's own database kept what it wrote, at the same time");
      const v = c.rt.deps.store.listEvents(c.id).filter((e) => e.type === VERIFIED_EVENT).map((e) => e.payload as VerifiedPayload);
      assert.equal(v.at(-1)?.passed, true, `the verify saw a run database, ${JSON.stringify(v.at(-1)?.grading)}`);
      assert.equal(end?.status, "done");
      assert.equal(c.evaluated(), 1);
      const seen = (await runGit(["show", `refs/heads/${taskBranch(c.id)}:src/seen.txt`], { gitDir: c.rt.deps.git.engineGit })).stdout.toString().trim();
      assert.equal(seen, "u_runner db /runner", "the agent saw its own database and no other");
      await c.rt.deps.workspace.destroy();
      assert.deepEqual(await leftovers(t.id), [], "the database container and its volume go with the slot");
    } finally {
      await c.finish();
    }
  });

  test("a project without services gets no database container and no DATABASE_URL", { timeout: 20 * 60_000 }, async () => {
    const c = await start(2, "");
    try {
      const slot = await slotOf(c.rt.deps.workspace);
      assert.ok(slot !== undefined);
      assert.equal(slot.runnerDatabaseUrl, undefined);
      assert.equal(await docker(["ps", "-aq", "--filter", `name=^${slot.db.name}$`], { timeoutMs: 60_000 }), "", "no database container");
    } finally {
      await c.finish();
    }
  });
});
