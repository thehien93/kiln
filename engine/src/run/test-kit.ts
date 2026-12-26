import { mkdirSync, mkdtempSync } from "node:fs";
import { fencedStore } from "./fenced-store.ts";
import type { FencedStore } from "./fenced-store.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRunner, RunInput, RunResult } from "../adapters/agent/index.ts";
import { WIP_CRASH_STEP, buildMessage } from "../checkpoint/index.ts";
import type { CheckpointRequest, CheckpointResult } from "../checkpoint/index.ts";
import type { Handoff, Plan, Task } from "../contract/index.ts";
import { resolveLimits } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import { dirReader } from "../context/index.ts";
import { freezeContract, initDossier } from "../dossier/index.ts";
import { createProjectRepos, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { Store, StoreError } from "../store/index.ts";
import { digestOf } from "./diff-facts.ts";
import { gradedForTest } from "../grader/test-support.ts";
import type { VerifyReport } from "../verify/index.ts";
import type { Verdict } from "../contract/index.ts";
import type { EvaluateHeadResult } from "../evaluate/index.ts";
import type { ContractReview, EvaluatorPort } from "./types.ts";
import { move } from "./transition.ts";
import type { PrepareResult, RunConfig, RunDeps, Workspace } from "./types.ts";
import type { SwitchInfo } from "./switches.ts";

export const KIT = fileURLToPath(new URL("../../../kit/", import.meta.url));
export const SCHEMA = fileURLToPath(new URL("../../../spec/handoff.schema.json", import.meta.url));
export const PLAN_SCHEMA = fileURLToPath(new URL("../../../spec/plan.schema.json", import.meta.url));
export const TASK_ID = "proj#1";
export const REF = "refs/heads/kiln/proj-1";
const NOW = new Date("2026-12-06T10:00:00Z");

export const TASK: Task = {
  task_id: TASK_ID, type: "feature", title: "T", objective: "O", acceptance_criteria: ["A one", "A two"],
  verification: { required: ["V1"] }, readiness: "ready",
};

export function planWith(n: number): Plan {
  const steps = Array.from({ length: n }, (_, i) => ({ id: `plan#${i + 1}`, title: `Step ${i + 1}`, description: "do it" }));
  return {
    task_id: TASK_ID, definition_of_done: "Done.", steps,
    ac_map: [{ ac_index: 1, verification: "test", step_ids: [steps[0]!.id] }, { ac_index: 2, verification: "test", step_ids: [steps.at(-1)!.id] }],
  };
}

export const PASS: VerifyReport = {
  outcome: "passed", passed: true, sha: "", verifyId: "x", stage: "verify", exitCode: 0, oomKilled: false, reason: "verify exited 0",
  evidence: { state: "valid", result: { passed: true, tiers: [{ tier: "V1", status: "pass" }] } } as VerifyReport["evidence"], vetoed: false,
  briefResult: null, logTail: "", durationMs: 1, cleanupFailed: false,
};
export const FAIL: VerifyReport = {
  ...PASS, outcome: "failed", passed: false, exitCode: 1, reason: "verify exited 1",
  evidence: { state: "not_collected" }, briefResult: { passed: false, tiers: [{ tier: "V1", status: "fail", summary: "boom" }] },
};

export function handoffOf(input: RunInput, over: Partial<Handoff> = {}): Handoff {
  return {
    task_id: input.taskId, run_id: input.runId, stage: "implement", attempt: 1, agent: { runtime: "claude", model: "m" }, status: "partial",
    summary: "did", completed_steps: [], next_steps: [], files_touched: [], decisions: [], dead_ends: [], notes: [], open_questions: [],
    blocker: null, verify_ref: null, context_pointers: [], ...over,
  };
}

export function resultOf(over: Partial<RunResult> & { handoff?: Handoff } = {}): RunResult {
  return {
    exitReason: "finished", events: [], eventCount: 1, invalidLines: { oversized: 0, invalidUtf8: 0, malformed: 0, truncated: 0 }, linesAfterFinal: 0,
    retryEvents: 0, budgetEnforcement: "cli", exitCode: 0, signal: null, killed: false, exitConfirmed: true, stderrTail: "", warnings: [], durationMs: 5, ...over,
  };
}

export function verdictOf(headSha: string, decision: "accept" | "reject", findings: Verdict["findings"] = []): Verdict {
  const pass = decision === "accept";
  return {
    task_id: TASK_ID, head_sha: headSha, agent: { runtime: "codex", model: "gpt-5" }, decision,
    criteria: { functional: pass ? "pass" : "fail", scope: "pass", tests: "pass", code_quality: "pass" },
    acceptance_criteria: [1, 2].map((i) => ({ ac_index: i, status: pass ? "pass" : "fail", evidence: "seen in the app" })), findings,
  } as Verdict;
}

/** A task that is already RUNNING at `stage`, reached through the transition table (a week 1 row is made by the migration test instead). */
/** A store whose writes always pass: for a test that builds one of the options of run/ by hand (they take a `FencedStore`, never the raw one). */
export const unfenced = (store: Store): FencedStore => fencedStore(store, (fn) => fn());

export function seedRunning(e: Env, maxRuns: number, stage: "plan" | "implement" = "implement"): void {
  e.store.createTask({ id: TASK_ID, project: "proj", maxRuns });
  move(e.deps, "readiness-ok");
  move(e.deps, "claim", { depsSatisfied: true });
  move(e.deps, "setup-ok");
  if (stage === "implement") move(e.deps, "contract-agreed");
}

/** An evaluator that accepts every head and agrees to every contract, for tests that run the real workspace and have no model to ask. */
export function acceptingEvaluator(): EvaluatorPort {
  return {
    identity: { runtime: "codex", model: "gpt-5" },
    evaluate: async (req) => ({ kind: "verdict", verdict: verdictOf(req.headSha, "accept"), healthchecks: 1, cleanupFailed: false }),
    reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }),
  };
}

export type Script = (input: RunInput, n: number) => RunResult | Promise<RunResult>;

export type Env = {
  dir: string; home: string; git: ProjectGit; store: Store; base: string; deps: RunDeps;
  calls: { prepare: string[]; prepareRoles: string[]; prepareSetups: (string | undefined)[]; changedCalls: number; agent: RunInput[]; checkpoints: CheckpointRequest[]; pushes: string[]; verify: string[]; destroyed: number; sleeps: number[]; startup: number };
  setSwitch(s: SwitchInfo | undefined): void;
  /** After this, every write through `deps.store` throws LEASE_LOST and writes nothing (a worker whose lease ran out). The raw `store` still reads. */
  loseLease(): void;
  /** A new worker holds the lease again. */
  regainLease(): void;
  /** What the fake `prepare` returns next (default ok). */
  prepareResult: PrepareResult | undefined;
  /** When it returns true for the sha, the fake `prepare` fails the `setup` command (only when setup is asked for). */
  setupFails: ((sha: string) => boolean) | undefined;
  /** The files (root level, whole content) the fake checkpoint puts in its commit; default: one new file `f-<run>`. */
  checkpointFiles: ((req: CheckpointRequest) => Record<string, string>) | undefined;
  /** What the fake `changedFiles` reports for the workspace (a planner that wrote files). */
  changed: string[];
  /** When set, the fake `changedFiles` throws it (a planner that broke `.git`). */
  changedError: Error | undefined;
  verifyScript: (sha: string, n: number) => VerifyReport | Promise<VerifyReport>;
  script: Script;
  /** What the fake evaluator does on each call (n counts from 1). Default: accept. */
  evalScript: (headSha: string, n: number) => EvaluateHeadResult | Promise<EvaluateHeadResult>;
  /** What the fake contract reviewer answers (n counts from 1). Default: agree. */
  reviewScript: (n: number) => ContractReview | Promise<ContractReview>;
  evalCalls: { headSha: string; implementers: readonly { runtime: string; model: string }[]; facts: string | undefined }[];
  /** A port whose brief leaves the diff-check facts out (the engine must not take its accept). Default false: the brief carries them, as `evaluateHead` does. */
  dropFacts: boolean;
  reviewCalls: number;
  /** Called inside `prepare`, e.g. to set a kill switch while the workspace is being made. */
  onPrepare: (() => void) | undefined;
  /** Called at the start of every push (checkpoint push or head push), before it works or fails. */
  onPush: (() => void) | undefined;
  pushStatus: "pushed" | "unchanged" | "foreign" | "missing" | "lease_failed";
  /** Thrown by the fake checkpoint after the commit is made and the ref moved, as the real push guard does (#80). */
  pushError: Error | undefined;
  /** How many pushes throw `pushError` before they work (default: all of them). */
  pushErrorCount: number;
  /** H8a restores the fake checkpoint reports. */
  restores: { path: string; action: "restored" | "removed"; reason: "instruction-file" }[];
  /** The files that the fake checkpoint commits on top of the base: a test changes them (inside a script) to play an agent that edits, deletes or adds a file. */
  files: Record<string, string>;
  startupReport: () => Awaited<ReturnType<RunDeps["startup"]>>;
  close(): void;
};

export type Options = { /** Extra files of the base commit, by path (with directories), added to `a.txt`. */ baseFiles?: Record<string, string>; /** The body of the frozen contract.md. */ contract?: string; /** Changes the frozen plan (steps, descriptions) before it is frozen. */ plan?: (p: Plan) => Plan; /** false: no frozen contract, so the loop runs the Plan stage. */ frozen?: boolean; steps?: number; limits?: Project["limits"]; runtime?: "claude" | "codex"; setup?: string };

function project(o: Options): Project {
  return {
    kiln: 1, id: "proj", repo: { path: "/x", base_branch: "main" },
    commands: { setup: o.setup, setup_install: "make setup-install", setup_generate: "make setup-generate", verify: "scripts/verify" } as Project["commands"],
    agents: { implement: { runtime: o.runtime ?? "claude", model: "model-x" }, evaluate: { runtime: "codex", model: "gpt-5" }, plan: { runtime: "claude", model: "claude-sonnet-4-5" } }, ...(o.limits === undefined ? {} : { limits: o.limits }),
  };
}

/** `{ "src/a.ts": "x" }` as the nested tree that `commitFiles` takes. */
type Tree = { [name: string]: string | Tree };
function nest(flat: Record<string, string>): Tree {
  const root: Tree = {};
  for (const [path, text] of Object.entries(flat)) {
    const parts = path.split("/");
    let at = root;
    for (const p of parts.slice(0, -1)) {
      const next = at[p];
      if (typeof next === "string") throw new Error(`${path}: ${p} is a file and a directory`);
      const dir: Tree = next ?? {};
      at[p] = dir;
      at = dir;
    }
    at[parts.at(-1)!] = text;
  }
  return root;
}

function failPush(e: Env): void {
  e.onPush?.();
  if (e.pushError === undefined || e.pushErrorCount <= 0) return;
  e.pushErrorCount--;
  throw e.pushError;
}

/** A workspace that makes real commits in engine.git instead of running containers. */
export function fakeWorkspace(e: Env, git: ProjectGit, env: { files: Record<string, string> }): Workspace {
  return {
    slot: { projectId: "proj", slotId: "s1" }, agentExec: () => { throw new Error("the fake agent does not use exec"); },
    paths: { cwd: "/work", settings: "/home/kiln/.claude/settings.json", schema: "/home/kiln/handoff.schema.json", planSchema: "/home/kiln/plan.schema.json", home: "/home/kiln", codexHome: "/home/kiln/.codex" },
    async prepare(i) {
      e.calls.prepare.push(i.sha);
      e.calls.prepareRoles.push(i.role);
      e.calls.prepareSetups.push(i.setup);
      e.onPrepare?.();
      if (i.setup !== undefined && e.setupFails?.(i.sha) === true) return { ok: false, kind: "setup_failed", detail: "npm ERR! build failed", steps: ["setup"] };
      return e.prepareResult ?? { ok: true, steps: ["kill", "setup", "kill", "home", "scan"], restored: [] };
    },
    async changedFiles() { e.calls.changedCalls++; if (e.changedError !== undefined) throw e.changedError; return e.changed; },
    async checkpoint(req): Promise<CheckpointResult> {
      e.calls.checkpoints.push(req);
      const steps = req.handoff === null ? [WIP_CRASH_STEP] : req.handoff.completed_steps;
      Object.assign(env.files, e.checkpointFiles?.(req) ?? { [`f-${req.runId}`]: "x\n" });
      const head = await commitFiles(git.engineGit, nest(env.files), { parent: req.assignedSha, message: buildMessage({ taskId: req.taskId, runId: req.runId, steps }), date: `2026-12-06T10:00:${String(e.calls.checkpoints.length).padStart(2, "0")}Z` });
      await runGit(["update-ref", req.ref, head], { gitDir: git.engineGit });
      await req.beforePush?.(head);
      failPush(e);
      if (e.pushStatus === "pushed" || e.pushStatus === "unchanged") {
        e.store.beginPush("proj", req.ref, head);
        e.store.promotePush("proj", req.ref);
      }
      const state = { project: "proj", ref: req.ref, pendingPushSha: null, lastPushedSha: null };
      const push = e.pushStatus === "pushed" ? { status: "pushed" as const, head, previous: null, reconcile: "clean" as const }
        : e.pushStatus === "unchanged" ? { status: "unchanged" as const, head, reconcile: "clean" as const }
        : e.pushStatus === "missing" ? { status: "missing" as const, state }
        : e.pushStatus === "lease_failed" ? { status: "lease_failed" as const, remoteHead: null, state }
        : { status: "foreign" as const, remoteHead: null, state };
      return { head, assignedSha: req.assignedSha, reused: false, steps, restores: e.restores, changed: [`f-${req.runId}`], omitted: { count: 0, paths: [] }, push };
    },
    async push(req, head) {
      e.calls.pushes.push(head);
      failPush(e);
      e.store.beginPush("proj", req.ref, head);
      e.store.promotePush("proj", req.ref);
      return { status: "pushed" as const, head, previous: null, reconcile: "clean" as const };
    },
    async verify(sha) {
      e.calls.verify.push(sha);
      return gradedForTest({ ...(await e.verifyScript(sha, e.calls.verify.length)), sha }, e.base);
    },
    async destroy() { e.calls.destroyed++; },
  };
}

/** A real engine.git, store and dossier; a fake workspace, agent and clock. The loop code under test is the real one. */
export async function makeEnv(o: Options = {}): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), "kiln-run-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const git = await createProjectRepos(join(dir, "repos"));
  const files0: Record<string, string> = { "a.txt": "one\n", ...o.baseFiles };
  const base = await commitFiles(git.engineGit, nest(files0), { branch: "main" });
  const store = Store.open(join(dir, "kiln.sqlite"), { clock: () => NOW });
  const lease = { lost: false };
  const taskYaml = `task_id: "${TASK_ID}"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A one\n  - A two\nverification:\n  required: [V1]\nreadiness: ready\n`;
  const { dossier } = initDossier(home, "proj", taskYaml);
  if (o.frozen !== false) freezeContract(dossier, o.plan?.(planWith(o.steps ?? 5)) ?? planWith(o.steps ?? 5), o.contract ?? "# contract\n");
  const prj = project(o);
  const cfg: RunConfig = { project: prj, task: TASK, limits: resolveLimits(prj), baseSha: base, ref: REF, remoteUrl: join(dir, "remote.git"), stepsPerRun: 3, kitDir: KIT };
  const env = { sw: undefined as SwitchInfo | undefined, files: { ...files0 } };
  const e = {
    dir, home, git, store, base, calls: { prepare: [], prepareRoles: [], prepareSetups: [], changedCalls: 0, agent: [], checkpoints: [], pushes: [], verify: [], destroyed: 0, sleeps: [], startup: 0 },
    prepareResult: undefined, setupFails: undefined, changed: [], changedError: undefined, onPrepare: undefined, pushStatus: "pushed", pushError: undefined, pushErrorCount: Infinity, restores: [], close: () => store.close(), loseLease: () => { lease.lost = true; }, regainLease: () => { lease.lost = false; },
    setSwitch: (s: SwitchInfo | undefined) => { env.sw = s; },
    evalScript: (sha: string) => ({ kind: "verdict", verdict: verdictOf(sha, "accept"), healthchecks: 1, cleanupFailed: false }), reviewScript: () => ({ decision: "agree", objections: [], cleanupFailed: false }), evalCalls: [], reviewCalls: 0,
    verifyScript: () => PASS, script: (i: RunInput) => resultOf({ handoff: handoffOf(i) }),
    startupReport: () => ({ outcomes: [], orphanSlots: [] }),
  } as unknown as Env;
  e.files = env.files;
  e.dropFacts = false;
  const workspace = fakeWorkspace(e, git, env);
  const agent = (): AgentRunner => ({ runtime: "claude", run: async (input) => { e.calls.agent.push(input); return await e.script(input, e.calls.agent.length); } });
  e.deps = {
    cfg, store: fencedStore(store, (fn) => { if (lease.lost) throw new StoreError("LEASE_LOST", "the lease is lost (test)"); return fn(); }), git, home, dossier, workspace, makeAgent: agent, hostSchemaPath: SCHEMA, hostPlanSchemaPath: PLAN_SCHEMA, agentEnv: { MODEL_KEY: "k-0123456789" },
    baseReader: async () => undefined, kitReader: dirReader(join(KIT, "skills")), scanner: { modulePath: "/kit/scan.mjs", exportName: "scanText" },
    activeSwitch: () => env.sw, sleep: async (ms) => { e.calls.sleeps.push(ms); }, now: () => 1_000_000, clock: () => NOW,
    startup: async () => { e.calls.startup++; return e.startupReport(); }, tmpDir: join(dir, "tmp"),
    evaluator: {
      identity: { runtime: "codex", model: "gpt-5" },
      evaluate: async (req) => {
        e.evalCalls.push({ headSha: req.headSha, implementers: req.implementers, facts: req.diffFacts?.text });
        const r = await e.evalScript(req.headSha, e.evalCalls.length);
        return r.kind === "verdict" && req.diffFacts !== undefined && !e.dropFacts ? { ...r, factsDigest: digestOf(req.diffFacts.text) } : r;
      },
      reviewContract: async () => await e.reviewScript(++e.reviewCalls),
    },
  };
  return e;
}
