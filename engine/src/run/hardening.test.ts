import assert from "node:assert/strict";
import { fencedStore } from "./fenced-store.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { readAllHandoffs } from "../dossier/index.ts";
import { MIGRATIONS, Store } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { runTask } from "./loop.ts";
import { recoverEngine } from "./recovery.ts";
import { openRuntime } from "./runtime.ts";
import { verifyId } from "./steps.ts";
import { TASK_ID, handoffOf, makeEnv, seedRunning, resultOf } from "./test-kit.ts";
import type { Env, Options } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
async function env(o: Options = {}): Promise<Env> {
  const e = await makeEnv(o);
  open.push(e);
  return e;
}
const task = (e: Env) => e.store.getTask(TASK_ID)!;

test("verify ids differ across task, sha, run, attempt and infra, and fit the id pattern", () => {
  const base = { runs: 1, infra: 0, attempts: 0 };
  const sha = "a".repeat(40);
  const ids = [
    verifyId("proj#1", sha, base), verifyId("proj#2", sha, base), verifyId("proj#1", "b".repeat(40), base),
    verifyId("proj#1", sha, { ...base, runs: 2 }), verifyId("proj#1", sha, { ...base, infra: 1 }), verifyId("proj#1", sha, { ...base, attempts: 1 }),
  ];
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z0-9][a-z0-9-]{3,40}$/);
  assert.equal(verifyId("proj#1", sha, base), ids[0], "the same inputs give the same id");
});

test("the agent process gets exactly the keys the engine chose, never the engine's own environment", async () => {
  process.env["KILN_TEST_LEAK"] = "must-not-reach-the-agent";
  const e = await env({ steps: 1 });
  e.script = (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
  await runTask(e.deps);
  delete process.env["KILN_TEST_LEAK"];
  assert.deepEqual(Object.keys(e.calls.agent[0]!.env).sort(), ["CODEX_HOME", "HOME", "MODEL_KEY"]);
});

test("the infra block says which failure came last", async () => {
  const e = await env({ steps: 3, limits: { max_infra_retries: 3 } });
  e.script = () => resultOf({ exitReason: "timed_out" });
  const end = await runTask(e.deps);
  assert.equal(end.reason, "max_infra_retries");
  assert.match(end.detail, /3 of 3 infrastructure retries used; last: agent run r-0003: timed_out/);
});

test("a run that finished without a handoff the dossier accepts counts one attempt and leaves a crash handoff", async () => {
  const e = await env({ steps: 1 });
  e.script = (input, n) => n === 1 ? resultOf({ exitReason: "finished" }) : resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
  const end = await runTask(e.deps);
  assert.equal(end.status, "done");
  assert.equal(task(e).attempts, 1);
  assert.equal(e.calls.checkpoints[0]!.handoff, null);
  assert.equal(readAllHandoffs(e.deps.dossier)[0]!.handoff.status, "partial");
});

test("each run that recovery closed as crashed at start counts once as infra; a discarded one does not", async () => {
  const e = await env({ steps: 1 });
  seedRunning(e, 20);
  e.startupReport = () => ({
    outcomes: [
      { taskId: TASK_ID, runId: 1, action: "checkpointed" }, { taskId: TASK_ID, runId: 2, action: "lost" },
      { taskId: TASK_ID, runId: 3, action: "discarded" }, { taskId: "other#1", runId: 4, action: "checkpointed" },
    ],
    orphanSlots: [],
  });
  e.script = (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
  await recoverEngine(e.deps);
  await runTask(e.deps);
  assert.equal(task(e).infra, 2);
  assert.deepEqual(e.calls.sleeps, [10_000, 20_000]);
});

const CODEX_PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: codex, model: gpt-5.1-codex }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;

test("a codex agent without prices is refused before anything is created; with prices it opens", async () => {
  const fixture = await buildFixture({ ".kiln/project.yaml": CODEX_PROJECT });
  const dir = mkdtempSync(join(tmpdir(), "kiln-codex-"));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`);
  const base = { taskFile, repo: fixture.project.engineGit, baseBranch: "main", home: join(dir, "home"), env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" } };
  await assert.rejects(openRuntime(base), /--codex-pricing/);
  const rt = await openRuntime({ ...base, codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 } });
  assert.equal(rt.deps.cfg.project.agents.implement.runtime, "codex");
  assert.deepEqual(rt.deps.evaluator?.identity, { runtime: "claude", model: "claude-sonnet-4-5" }, "the real evaluator is wired from agents.evaluate");
  assert.equal(typeof rt.deps.setupRunner, "function");
  assert.ok(!JSON.stringify(rt.deps.agentEnv).includes("k-9876543210"), "the evaluator's key is not in the agent's env");
  rt.close();
  await fixture.cleanup();
});

test("a week 1 database (RUNNING without a stage, no transition events) keeps running after the migration", async () => {
  const e = await env({ steps: 3 });
  const path = join(e.dir, "week1.sqlite");
  const old = Store.open(path, { clock: () => new Date("2026-12-06T10:00:00Z"), migrations: [MIGRATIONS[0]!] });
  old.createTask({ id: TASK_ID, project: "proj", maxRuns: 20, status: "RUNNING" });
  old.close();
  e.store.close();
  e.store = Store.open(path, { clock: () => new Date("2026-12-06T10:00:00Z") });
  e.deps.store = fencedStore(e.store, (fn) => fn());
  e.close = () => e.store.close();
  assert.equal(task(e).stage, "implement");
  e.script = (i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
});

test("a week 1 task that was DONE (AWAIT_HUMAN) is still done and spawns nothing", async () => {
  const e = await env({ steps: 3 });
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 20, status: "AWAIT_HUMAN" });
  e.store.appendEvent({ taskId: TASK_ID, type: "task.completed", payload: { reason: "complete", detail: "x" } });
  const end = await runTask(e.deps);
  assert.deepEqual([end.status, e.calls.agent.length, e.evalCalls.length], ["done", 0, 0]);
});

test("a project without agents.evaluate is refused before anything is created, and the message says what to add", async () => {
  const fixture = await buildFixture({ ".kiln/project.yaml": CODEX_PROJECT.replace(/, evaluate: \{[^}]*\}/, "") });
  const dir = mkdtempSync(join(tmpdir(), "kiln-noeval-"));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`);
  const home = join(dir, "home");
  await assert.rejects(
    openRuntime({ taskFile, repo: fixture.project.engineGit, baseBranch: "main", home, env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" }, codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 } }),
    /agents\.evaluate is missing.*evaluate: \{ runtime: claude, model:/,
  );
});
