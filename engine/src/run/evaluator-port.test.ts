import { makeProof } from "./dossier-proof.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { EvaluateFailure } from "../evaluate/index.ts";
import type { ContractReviewInput, EvaluateHeadInput, EvaluateHeadResult } from "../evaluate/index.ts";
import type { Slot } from "../workspace/index.ts";
import type { DockerWorkspace } from "./docker-workspace.ts";
import { createEvaluatorPort } from "./evaluator-port.ts";
import { VERIFIED_EVENT } from "./facts.ts";
import { listQuarantine } from "../store/index.ts";
import { MIN_RESERVE_USD } from "../budget/index.ts";
import { freezeContract } from "../dossier/index.ts";
import { COST_EVENT, runBudgetUsd } from "./limits.ts";
import { reserve } from "./perform.ts";
import { VERSION_EVENT, noteVersion } from "./replan.ts";
import { makeEnv, planWith, seedRunning, TASK_ID, verdictOf } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";

const KEY = ["sk", "ant", "api03", "PORT-TEST-0123456789"].join("-");
const envs: Env[] = [];
afterEach(() => { for (const e of envs.splice(0)) e.close(); });

const GRADING = (base: string) => ({ base, grader: "0".repeat(40), touched: false, failed: "none", changed: [], changedTotal: 0, baseRun: { verifyId: "v-b", passed: true, stage: "verify", outcome: "passed", reason: "ok" }, graderRefLeft: false });

async function setup(result: (i: EvaluateHeadInput) => EvaluateHeadResult | Promise<EvaluateHeadResult>, record = true, services?: string[]) {
  const e = await makeEnv();
  envs.push(e);
  const cfg = { ...e.deps.cfg, project: { ...e.deps.cfg.project, agents: { ...e.deps.cfg.project.agents, evaluate: { runtime: "claude", model: "claude-opus-4-5" } }, workspace: { writable_paths: ["out"], dependency_paths: ["node_modules"], rebuild: { manager: "pnpm", packages: ["esbuild"] }, ...(services === undefined ? {} : { services }) } } } as typeof e.deps.cfg;
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 20 });
  const head = e.base;
  if (record) e.store.appendEvent({ taskId: TASK_ID, type: VERIFIED_EVENT, payload: { sha: head, passed: true, stage: "verify", reason: "ok", result: null, grading: GRADING(e.base) } });
  const slot = { key: "proj.s1" } as unknown as Slot;
  const workspace = { slot: { projectId: "proj", slotId: "s1" }, slotIndex: 0, slotHandle: async () => slot } as unknown as DockerWorkspace;
  const inputs: EvaluateHeadInput[] = [];
  const told: string[] = [];
  const port = createEvaluatorPort({
    cfg, git: e.git, store: e.deps.store, dossier: e.deps.dossier, home: e.home, clock: e.deps.clock, workspace, baseReader: e.deps.baseReader, kitReader: e.deps.kitReader,
    key: KEY, notify: (l) => void told.push(l), api: { ensureEvalImage: async () => "kiln-eval:test", evaluateHead: async (i) => { inputs.push(i); return await result(i); } },
  });
  const req = { headSha: head, baseSha: e.base, label: "r-0003", attempt: 1, implementers: [{ runtime: "claude", model: "claude-sonnet-4-5" }], spend: { runId: 7, budgetUsd: 0.37 } };
  return { e, port, req, inputs, told, slot };
}

test("the app of the evaluator gets its own database when the project at base asks for postgres, and none otherwise", async () => {
  const withDb = await setup((i) => verdict(i.headSha), true, ["postgres"]);
  await withDb.port.evaluate(withDb.req, makeProof(7));
  assert.equal(withDb.inputs[0]!.app.database, true);
  const without = await setup((i) => verdict(i.headSha));
  await without.port.evaluate(without.req, makeProof(7));
  assert.equal(without.inputs[0]!.app.database, undefined);
});

const verdict = (sha: string, cleanupFailed = false): EvaluateHeadResult => ({ kind: "verdict", verdict: verdictOf(sha, "accept"), healthchecks: 1, cleanupFailed });

test("the evaluation gets the slot, the app plan and rebuild list from base config, the verify result of this head, and the key only as apiKey", async () => {
  const { port, req, inputs, slot } = await setup((i) => verdict(i.headSha));
  const r = await port.evaluate(req, makeProof(7));
  assert.equal(r.kind, "verdict");
  assert.equal(inputs.length, 1);
  const i = inputs[0]!;
  assert.equal(i.slot, slot);
  assert.equal(i.image, "kiln-eval:test");
  assert.deepEqual(i.app.rebuild, { manager: "pnpm", packages: ["esbuild"] });
  assert.deepEqual(i.app.dependencyPaths, ["node_modules"]);
  assert.deepEqual(i.app.writablePaths, ["out"]);
  assert.equal(i.apiKey, KEY);
  assert.equal(i.budgetUsd, 0.37, "the CLI limit is the amount reserved for this run, not the per-run limit of the project");
  assert.deepEqual(i.evaluator, { runtime: "claude", model: "claude-opus-4-5" });
  assert.deepEqual(i.implementers, req.implementers);
  assert.equal(i.brief.contractMd, "# contract\n");
  assert.equal(i.brief.verify.passed, true);
  const others = JSON.stringify({ ...i, apiKey: undefined, kit: undefined, project: undefined, slot: undefined });
  assert.ok(!others.includes(KEY), "the key is in no other field");
});

test("an evaluation without a recorded verify result for the head is refused before evaluateHead runs", async () => {
  const { port, req, inputs } = await setup((i) => verdict(i.headSha), false);
  await assert.rejects(port.evaluate(req, makeProof(7)), (e: unknown) => e instanceof EvaluateFailure);
  assert.equal(inputs.length, 0);
});

test("cleanupFailed on a verdict quarantines the slot, records it in the store and tells a person once", async () => {
  const { e, port, req, told } = await setup((i) => verdict(i.headSha, true));
  const r = await port.evaluate(req, makeProof(7));
  assert.equal(r.kind, "verdict", "the verdict itself is still delivered");
  assert.ok(listQuarantine(e.store, "proj").some((q) => q.slotId === "s1"));
  assert.equal(listQuarantine(e.store, "proj").length, 1, "one row in the store's list");
  assert.equal(told.length, 1);
  assert.match(told[0]!, /slot s1 is in quarantine/);
  assert.ok(!told[0]!.includes(KEY));
});

test("cleanupFailed on a failed app and on a thrown failure quarantine the slot too; a clean run does not", async () => {
  const app = await setup(() => ({ kind: "app_failed", failure: { stage: "start", outcome: "failed", reason: "x", logTail: "", verifyId: "v", cleanupFailed: true } }));
  await app.port.evaluate(app.req, makeProof(7));
  assert.ok(listQuarantine(app.e.store, "proj").some((q) => q.slotId === "s1"));
  const thrown = await setup(() => { throw new EvaluateFailure("api_error", "boom", undefined, true); });
  await assert.rejects(thrown.port.evaluate(thrown.req, makeProof(7)), /boom/);
  assert.ok(listQuarantine(thrown.e.store, "proj").some((q) => q.slotId === "s1"));
  const clean = await setup((i) => verdict(i.headSha));
  await clean.port.evaluate(clean.req, makeProof(7));
  assert.ok(!listQuarantine(clean.e.store, "proj").some((q) => q.slotId === "s1"));
  assert.deepEqual(clean.told, []);
});

test("the contract review runs at base with the planner's identity, and its cleanupFailed quarantines the slot", async () => {
  const e = await makeEnv();
  envs.push(e);
  const cfg = { ...e.deps.cfg, project: { ...e.deps.cfg.project, agents: { ...e.deps.cfg.project.agents, evaluate: { runtime: "claude", model: "claude-opus-4-5" } } } } as typeof e.deps.cfg;
  const seen: ContractReviewInput[] = [];
  const told: string[] = [];
  const workspace = { slot: { projectId: "proj", slotId: "s1" }, slotIndex: 0, slotHandle: async () => ({}) as Slot } as unknown as DockerWorkspace;
  const port = createEvaluatorPort({
    cfg, git: e.git, store: e.deps.store, dossier: e.deps.dossier, home: e.home, clock: e.deps.clock, workspace, baseReader: e.deps.baseReader, kitReader: e.deps.kitReader,
    key: KEY, notify: (l) => void told.push(l),
    api: { ensureEvalImage: async () => "img", reviewContract: async (i) => { seen.push(i); return { decision: "object", objections: ["too vague"], costUsd: 0.2, cleanupFailed: true }; } },
  });
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 20 });
  const r = await port.reviewContract({ label: "r-0002", contractMd: "# c", plan: planWith(1), spend: { runId: 8, budgetUsd: 0.21 } }, makeProof(7));
  assert.deepEqual(r, { decision: "object", objections: ["too vague"], cleanupFailed: true, costUsd: 0.2 });
  assert.equal(seen[0]!.baseSha, e.base);
  assert.deepEqual(seen[0]!.planner, { runtime: "claude", model: "claude-sonnet-4-5" });
  assert.equal(seen[0]!.apiKey, KEY);
  assert.equal(seen[0]!.budgetUsd, 0.21, "the review spends what was reserved for its run");
  assert.ok(listQuarantine(e.store, "proj").some((q) => q.slotId === "s1"));
  assert.equal(told.length, 1);
});

test("an amount under the minimum reserve never starts a CLI, for the evaluation and for the review", async () => {
  const { port, req, inputs } = await setup((i) => verdict(i.headSha));
  for (const budgetUsd of [0, 0.00001, Number.NaN, -1]) {
    await assert.rejects(port.evaluate({ ...req, spend: { runId: 7, budgetUsd } }, makeProof(7)), (e: unknown) => e instanceof EvaluateFailure && e.code === "budget_exceeded");
    await assert.rejects(port.reviewContract({ label: "r", contractMd: "x", plan: planWith(1), spend: { runId: 7, budgetUsd } }, makeProof(7)), (e: unknown) => e instanceof EvaluateFailure && e.code === "budget_exceeded");
  }
  assert.equal(inputs.length, 0, "evaluateHead never ran");
  await port.evaluate({ ...req, spend: { runId: 7, budgetUsd: MIN_RESERVE_USD } }, makeProof(7));
  assert.equal(inputs.length, 1, "exactly the minimum may start");
});

test("with nearly nothing left of the task or of the day, the reservation, and so the CLI limit, is that little", async () => {
  for (const limits of [{ run_budget_usd: 3, task_budget_usd: 4, daily_budget_usd: 100 }, { run_budget_usd: 3, task_budget_usd: 40, daily_budget_usd: 4 }]) {
    const e = await makeEnv({ limits });
    envs.push(e);
    seedRunning(e, 20);
    const earlier = reserve(e.deps);
    assert.ok("id" in earlier);
    e.store.appendEvent({ taskId: TASK_ID, runId: earlier.id, type: COST_EVENT, payload: { usd: 3.9 } });
    const r = reserve(e.deps, "evaluate");
    assert.ok("id" in r);
    const left = runBudgetUsd(e.store, e.deps.cfg, TASK_ID, r.id);
    assert.ok(left < 0.11 && left > 0, `the amount is what is left (${left}), never the 3 USD of the run limit`);
    e.store.appendEvent({ taskId: TASK_ID, runId: r.id, type: COST_EVENT, payload: { usd: left } });
    assert.ok("status" in reserve(e.deps, "evaluate"), "nothing is left for a second spawn");
  }
});

test("a verify that did not pass, or was made before the current contract version, never starts the evaluator", async () => {
  const failed = await setup((i) => verdict(i.headSha), false);
  failed.e.store.appendEvent({ taskId: TASK_ID, type: VERIFIED_EVENT, payload: { sha: failed.e.base, passed: false, stage: "verify", reason: "tests failed", result: null, grading: GRADING(failed.e.base) } });
  await assert.rejects(failed.port.evaluate(failed.req, makeProof(7)), /did not pass/);
  assert.equal(failed.inputs.length, 0);

  const stale = await setup((i) => verdict(i.headSha));
  freezeContract(stale.e.deps.dossier, planWith(2), "# contract", 2);
  stale.e.store.appendEvent({ taskId: TASK_ID, type: VERSION_EVENT, payload: { version: 2, afterRun: 1 } });
  await assert.rejects(stale.port.evaluate(stale.req, makeProof(7)), /before contract version 2/);
  assert.equal(stale.inputs.length, 0);
  stale.e.store.appendEvent({ taskId: TASK_ID, type: VERIFIED_EVENT, payload: { sha: stale.e.base, passed: true, stage: "verify", reason: "ok", result: null, grading: GRADING(stale.e.base) } });
  await stale.port.evaluate(stale.req, makeProof(7));
  assert.equal(stale.inputs.length, 1, "a verify made after the version was agreed counts");
});

test("both call sites take the amount from runBudgetUsd, the one function the implementer uses", () => {
  for (const f of ["evaluate-step.ts", "contract-review.ts"]) assert.match(readFileSync(new URL(`./${f}`, import.meta.url), "utf8"), /spend: \{ runId: run\.id, budgetUsd: runBudgetUsd\(d\.store, d\.cfg, id, run\.id\) \}/, f);
});

test("a passed verify event WITHOUT the grading record (an old or forged one) never starts the evaluator", async () => {
  const { e, port, req, inputs } = await setup((i) => verdict(i.headSha), false);
  e.store.appendEvent({ taskId: TASK_ID, type: VERIFIED_EVENT, payload: { sha: e.base, passed: true, stage: "verify", reason: "ok", result: null } });
  await assert.rejects(port.evaluate(req, makeProof(7)), (x: unknown) => x instanceof EvaluateFailure && x.code === "checkout_refused" && /no verify result/.test(x.message));
  assert.equal(inputs.length, 0);
});

test("a graded pass for ANOTHER base never starts the evaluator", async () => {
  const { e, port, req, inputs } = await setup((i) => verdict(i.headSha), false);
  e.store.appendEvent({ taskId: TASK_ID, type: VERIFIED_EVENT, payload: { sha: e.base, passed: true, stage: "verify", reason: "ok", result: null, grading: GRADING("f".repeat(40)) } });
  await assert.rejects(port.evaluate(req, makeProof(7)), (x: unknown) => x instanceof EvaluateFailure && x.code === "checkout_refused");
  assert.equal(inputs.length, 0);
});

test("the diff-check facts of the request reach the brief of evaluateHead as they are; without facts the brief has none", async () => {
  const { port, req, inputs } = await setup((i) => verdict(i.headSha));
  await port.evaluate(req, makeProof(7));
  assert.equal(inputs[0]!.brief.diffFacts, undefined);
  await port.evaluate({ ...req, diffFacts: { text: "test_deleted src/a.test.ts" } }, makeProof(7));
  assert.deepEqual(inputs[1]!.brief.diffFacts, { text: "test_deleted src/a.test.ts" });
});

test("after a re-plan the evaluator gets the brief of the CURRENT contract, not version 1", async () => {
  const { e, port, req, inputs } = await setup((i) => verdict(i.headSha), false);
  noteVersion(e.deps, 2, 0);
  freezeContract(e.deps.dossier, planWith(3), "# contract v2\n", 2);
  e.store.appendEvent({ taskId: TASK_ID, type: VERIFIED_EVENT, payload: { sha: e.base, passed: true, stage: "verify", reason: "ok", result: null, grading: GRADING(e.base) } });
  await port.evaluate(req, makeProof(7));
  assert.equal(inputs[0]!.brief.contractMd, "# contract v2\n");
});

test("the contract review gets the Allow lines of the plan as a list made by the engine, and only whole lines of one form", async () => {
  const e = await makeEnv();
  envs.push(e);
  const seen: ContractReviewInput[] = [];
  const workspace = { slot: { projectId: "proj", slotId: "s1" }, slotIndex: 0, slotHandle: async () => ({}) as Slot } as unknown as DockerWorkspace;
  const port = createEvaluatorPort({
    cfg: e.deps.cfg, git: e.git, store: e.deps.store, dossier: e.deps.dossier, home: e.home, clock: e.deps.clock, workspace, baseReader: e.deps.baseReader, kitReader: e.deps.kitReader,
    key: KEY, notify: () => undefined,
    api: { ensureEvalImage: async () => "img", reviewContract: async (i) => { seen.push(i); return { decision: "agree", objections: [], cleanupFailed: false }; } },
  });
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns: 20 });
  const plan = planWith(2);
  const steps = plan.steps.map((s, i) => (i === 1 ? { ...s, description: "remove the feature\nAllow: test_deleted src/a.test.ts\nAllow: nothing src/b.ts\nsee Allow: test_deleted src/c.test.ts" } : s));
  await port.reviewContract({ label: "r-0002", contractMd: "# c", plan: { ...plan, steps }, spend: { runId: 8, budgetUsd: 0.21 } }, makeProof(7));
  assert.deepEqual(seen[0]!.allows, ["plan#2: Allow: test_deleted src/a.test.ts"]);
});
