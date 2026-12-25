import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { Plan } from "../contract/index.ts";
import type { EvaluateHeadInput } from "../evaluate/index.ts";
import { readFileAt, runGit } from "../git/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { Fixture } from "../verify/test-fixture.ts";
import type { Slot } from "../workspace/index.ts";
import { DIFF_ACCEPTED_EVENT, DIFF_CHECKED_EVENT, RISK_FLOOR_EVENT, digestOf } from "./diff-facts.ts";
import type { DiffFactsPayload } from "./diff-facts.ts";
import { runTask } from "./loop.ts";
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import { fakeWorkspace, handoffOf, makeEnv, planWith, resultOf, verdictOf } from "./test-kit.ts";
import type { Script } from "./test-kit.ts";

// AJ: the diff check through the REAL `openRuntime` (its store and locks, dossier, project git, config, evaluator port) and `runTask`. Only what
// a container or a model would do is replaced: the workspace (a fake that commits in the real engine.git), the agent, and `evaluateHead`.
const TASK = "proj#1";
const PROJECT = `kiln: 1
id: proj
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const TEST_FILE = "src/a.test.ts";
const TEST_TEXT = "import { test } from 'node:test';\ntest('adds', () => {});\n";
const ALLOW = `Allow: test_deleted ${TEST_FILE}`;

const toClose: { close(): void }[] = [];
const fixtures: Fixture[] = [];
afterEach(async () => { for (const c of toClose.splice(0)) c.close(); for (const f of fixtures.splice(0)) await f.cleanup(); });

async function treeOf(gitDir: string, sha: string): Promise<Record<string, string>> {
  const names = (await runGit(["ls-tree", "-r", "--name-only", "-z", sha], { gitDir })).stdout.toString("utf8").split("\0").filter((n) => n !== "");
  const out: Record<string, string> = {};
  for (const n of names) out[n] = (await readFileAt(gitDir, sha, n)).toString("utf8");
  return out;
}

async function run(plan: (p: Plan) => Plan) {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT, [TEST_FILE]: TEST_TEXT, "src/a.ts": "export const a = 1;\n" });
  fixtures.push(fixture);
  const dir = mkdtempSync(join(tmpdir(), "kiln-dcrt-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(dir, "task.yaml"), `task_id: "${TASK}"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A one\n  - A two\nverification:\n  required: [V1]\nreadiness: ready\n`);
  const plan3 = plan({ ...planWith(3), task_id: TASK });
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan3));
  const seen: EvaluateHeadInput[] = [];
  const slot = { projectId: "proj", slotId: "s1", ports: { app: 3000 }, runner: { name: "r" }, key: "proj.s1" } as unknown as Slot;
  const rt: Runtime = await openRuntime({
    taskFile: join(dir, "task.yaml"), planFile: join(dir, "plan.json"), repo: fixture.project.engineGit, baseBranch: "main", home, env: { ANTHROPIC_API_KEY: "k-0123456789" }, slot,
    recoverSlots: { list: async () => [], destroy: async () => undefined },
    evaluatorApi: {
      ensureEvalImage: async () => "kiln-eval:test",
      reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }),
      evaluateHead: async (i) => {
        seen.push(i);
        const facts = i.brief.diffFacts;
        return { kind: "verdict", verdict: verdictOf(i.headSha, "accept"), healthchecks: 1, cleanupFailed: false, ...(facts === undefined ? {} : { factsDigest: digestOf(facts.text) }) };
      },
    },
  });
  toClose.push(rt);
  const base = rt.deps.cfg.baseSha;
  // The agent, the workspace and the verify result are fakes (the outer edge); the git they commit in is the runtime's own engine.git.
  const e = await makeEnv({ steps: 3 });
  toClose.push(e);
  e.base = base;
  e.store = rt.deps.store;
  Object.assign(e, { files: await treeOf(rt.deps.git.engineGit, base) });
  const finish: Script = (i) => { delete e.files[TEST_FILE]; return resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }); };
  e.script = finish;
  rt.deps.workspace = fakeWorkspace(e, rt.deps.git, { files: e.files });
  rt.deps.makeAgent = e.deps.makeAgent;
  return { rt, e, seen, base };
}

const allowing = (...lines: string[]) => (p: Plan): Plan => ({ ...p, steps: p.steps.map((s, i) => (i === 1 ? { ...s, description: [s.description, ...lines].join("\n") } : s)) });
const events = (rt: Runtime, type: string) => rt.deps.store.listEvents(TASK).filter((x) => x.type === type);

test("openRuntime + runTask: an agent that deletes a test and a plan with no line for it: the head is rejected by the engine, the evaluator is never started on it", async () => {
  const { rt, e, seen } = await run((p) => p);
  e.script = (i, n) => { if (n > 1) Object.assign(e.files, { [TEST_FILE]: TEST_TEXT }); else delete e.files[TEST_FILE]; return resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) }); };
  const end = await runTask(rt.deps);
  assert.equal(end.status, "done", end.detail);
  const checked = events(rt, DIFF_CHECKED_EVENT).map((x) => x.payload as DiffFactsPayload);
  assert.equal(checked.length, 2);
  assert.ok(checked[0]!.facts.some((f) => f.kind === "test_deleted" && f.path === TEST_FILE));
  assert.equal(checked[1]!.facts.length, 0, "the honest head");
  assert.equal(seen.length, 1, "one evaluation, of the honest head");
  assert.equal(seen[0]!.headSha, checked[1]!.sha);
  assert.equal(seen[0]!.brief.diffFacts, undefined);
  assert.equal(events(rt, RISK_FLOOR_EVENT).length, 1);
});

test("openRuntime + runTask: with the line in a step of the plan the evaluator brief carries the facts and the accept keeps them", async () => {
  const { rt, seen } = await run(allowing(ALLOW));
  const end = await runTask(rt.deps);
  assert.equal(end.status, "done", end.detail);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.brief.diffFacts?.text ?? "", /test_deleted src\/a\.test\.ts/);
  assert.equal(events(rt, DIFF_ACCEPTED_EVENT).length, 1);
  assert.equal((events(rt, RISK_FLOOR_EVENT)[0]!.payload as { tier: string }).tier, "high");
});
