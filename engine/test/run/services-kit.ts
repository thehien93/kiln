import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClaudeRunner } from "../../src/adapters/agent/index.ts";
import { initBare } from "../../src/git/test-helpers.ts";
import { buildFixture, passingChecks } from "../../src/verify/test-fixture.ts";
import type { FixtureFiles } from "../../src/verify/test-fixture.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { destroySlot } from "../../src/workspace/index.ts";
import type { Slot } from "../../src/workspace/index.ts";
import type { TestEnv } from "../workspace/docker-helpers.ts";
import type { DockerWorkspace } from "../../src/run/docker-workspace.ts";
import { recoverEngine } from "../../src/run/recovery.ts";
import { openRuntime } from "../../src/run/runtime.ts";
import type { RuntimeOptions } from "../../src/run/runtime.ts";
import { verdictOf } from "../../src/run/test-kit.ts";
import type { EvaluatorPort } from "../../src/run/types.ts";
import type { Workspace } from "../../src/run/types.ts";

// Test support of the services docker tests (#178): a project that asks for postgres, a fake agent, and `openRuntime` over real containers.
const sh = promisify(execFile);
export const PROJECT = "sv";
export const TAINT = "agent_wrote_this";
export const REACH = "const s=require('net').connect(5432,'db');s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),5000)";
// The verify command: its DATABASE_URL names a run database and a run role (not the agent's), it reaches the db alias, and it lives long
// enough for the test to look at the databases of the cluster while it runs.
export const V3 = `case "$DATABASE_URL" in postgres://u_run_*@db:5432/run_*) ;; *) echo "DATABASE_URL=$DATABASE_URL"; exit 1;; esac; node -e "${REACH}" && sleep 25`;

const PROJECT_YAML = readFileSync(new URL("./services-project.yaml", import.meta.url), "utf8");
export const projectYaml = (remote: string, services: string): string => PROJECT_YAML.replace("__PROJECT__", PROJECT).replace("__REMOTE__", remote).replace("__SERVICES__", services);
export const PLAN = (id: string): object => ({
  task_id: id, definition_of_done: "src/step1.txt exists.", steps: [{ id: "plan#1", title: "Step 1", description: "Write src/step1.txt" }],
  ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step1.txt exists", step_ids: ["plan#1"] }],
});
export const taskYaml = (id: string): string => `task_id: "${id}"\ntype: feature\ntitle: One step\nobjective: Do one step\nacceptance_criteria:\n  - First\n  - Second\nverification:\n  required: [V1]\nreadiness: ready\n`;

// The agent writes what it sees of its database (the name and the role, never the password) into the branch.
export const agentSource = `#!/usr/bin/env node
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

/** The slot that `openRuntime` made lazily: the workspace of the runtime is the docker one. */
export async function slotOf(ws: Workspace): Promise<Slot> {
  if (!isDockerWorkspace(ws)) throw new Error("the runtime did not make a docker workspace");
  return await ws.slotHandle();
}
export const isDockerWorkspace = (ws: Workspace): ws is DockerWorkspace => "slotHandle" in ws;

export const psql = async (container: string, db: string, text: string): Promise<string> =>
  (await docker(["exec", container, "psql", "-X", "-A", "-t", "-U", "postgres", "-d", db, "-c", text], { timeoutMs: 60_000 })).trim();


export type CaseOptions = {
  n: number;
  services: string;
  /** Extra files of the base commit (the app, the grader files). */
  files?: FixtureFiles;
  /** Source of the fake agent; default writes src/step1.txt and src/seen.txt. */
  agent?: string;
  /** The V3 command of the checks. */
  v3?: string;
  /** Extra options of `openRuntime` (the seams, the evaluator hooks). */
  open?: Partial<RuntimeOptions>;
  /** Changes the project.yaml before it is committed (writable paths, rebuild, limits). */
  tune?: (yaml: string) => string;
  /** Appended to the Makefile (START_CMD, HEALTHCHECK_CMD). */
  make?: string;
  /** Replace the evaluator by one that accepts and counts. Default true; false keeps the real port (the model of the evaluator is faked by `open.evaluatorForTests`). */
  fakeEvaluator?: boolean;
};

export async function openCase(t: TestEnv, verifyImage: string, c: CaseOptions) {
  const id = `${PROJECT}#${c.n}`;
  const dir = join(t.dir, `case-${c.n}`);
  mkdirSync(dir, { recursive: true });
  const remote = await initBare(join(dir, "remote.git"));
  const makefile = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}\nINSTALL_CMD = true\nGENERATE_CMD = true\n${c.make ?? ""}\n`;
  const checks = { ...passingChecks(), tiers: { ...(passingChecks()["tiers"] as object), V3: { commands: [["sh", "-c", c.v3 ?? V3]] } } };
  const fixture = await buildFixture({ ".kiln/project.yaml": (c.tune ?? ((y: string) => y))(projectYaml(remote, c.services)), Makefile: makefile, "tools/agent.mjs": ["100755", c.agent ?? agentSource], ...c.files }, checks);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(dir, "task.yaml"), taskYaml(id));
  writeFileSync(join(dir, "plan.json"), JSON.stringify(PLAN(id)));
  await sh("chmod", ["-R", "a+rX", dir, fixture.dir]);
  await sh("chmod", ["a+rx", home]);
  const slotId = t.newSlotId();
  const rt = await openRuntime({
    taskFile: join(dir, "task.yaml"), repo: fixture.project.engineGit, baseBranch: "main", home, planFile: join(dir, "plan.json"),
    env: { ANTHROPIC_API_KEY: ["sk", "ant", "api03", "CANARY-services-0123456789"].join("-") }, labels: t.labels, image: t.image, verifyImage, slotId, ...c.open,
  });
  let evaluated = 0;
  if (c.fakeEvaluator !== false) {
    const evaluator: EvaluatorPort = {
      identity: { runtime: "codex", model: "gpt-5" },
      evaluate: async (req) => { evaluated++; return { kind: "verdict", verdict: verdictOf(req.headSha, "accept"), healthchecks: 1, cleanupFailed: false }; },
      reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }),
    };
    rt.deps.evaluator = evaluator;
  }
  await recoverEngine(rt.deps);
  rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: "/work/tools/agent.mjs" });
  const finish = async (): Promise<void> => {
    try { rt.close(); } catch { /* closed */ }
    await destroySlot(PROJECT, slotId).catch(() => undefined);
    await fixture.cleanup();
  };
  return { id, rt, fixture, dir, home, slotId, evaluated: () => evaluated, finish };
}

/** An image that does not exist, for `dbImageForTests`: the database service of the slot cannot start. */
export const MISSING_DB_IMAGE = "kiln-missing-db-image:none";
