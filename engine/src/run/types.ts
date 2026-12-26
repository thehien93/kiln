import type { FencedStore } from "./fenced-store.ts";
import type { CleanText } from "../state/clean.ts";
import type { AgentRunner, ExecFn, RunInput, RunResult } from "../adapters/agent/index.ts";
import type { Proof } from "./dossier-proof.ts";
import type { CheckpointRequest, CheckpointResult, RecoveryReport } from "../checkpoint/index.ts";
import type { ResolvedLimits, Project, Task } from "../contract/index.ts";
import type { BaseReader } from "../context/index.ts";
import type { Dossier } from "../dossier/index.ts";
import type { ProjectGit } from "../git/index.ts";
import type { PushResult, TokenProvider } from "../publish/index.ts";
import type { Store } from "../store/index.ts";
import type { GradedVerify } from "../grader/index.ts";
import type { SetupRunner } from "../recovery/index.ts";
import type { SwitchInfo } from "./switches.ts";
import type { AgentIdentity, EvaluateHeadResult } from "../evaluate/index.ts";
import type { Plan } from "../contract/index.ts";

/**
 * What one run may spend: the run's own id and the amount reserved for it at admission (the per-run limit cut to what the task and the
 * day had left, `runBudgetUsd`). Required for every role: the CLI limit is `budgetUsd` and nothing else.
 */
export type SpendGrant = { runId: number; budgetUsd: number };

/** The evaluator's answer on a contract (spec 6.1 Plan gate): agree, or object with reasons (untrusted text). */
export type ContractReview = { decision: "agree" | "object"; objections: readonly string[]; costUsd?: number; cleanupFailed: boolean };

/**
 * Everything the loop needs from the evaluator, injected so that one process can run many tasks and tests need no
 * container. Production builds it from `evaluateHead` (evaluate/) and a contract reviewer; a failure is an
 * `EvaluateFailure` (class infra, config or policy) thrown by either call.
 */
export interface EvaluatorPort {
  /** The evaluator's own (runtime, model): compared with the planner for the contract review. */
  readonly identity: AgentIdentity;
  /** One isolated evaluation of `headSha`; `implementers` come from the engine's own run records. */
  evaluate(req: { headSha: string; baseSha: string; label: string; attempt: number; implementers: readonly AgentIdentity[]; spend: SpendGrant; /** The diff-check facts of the head, when there are any: the brief must carry exactly this text. */ diffFacts?: { text: string } }, proof: Proof): Promise<EvaluateHeadResult>;
  reviewContract(req: { label: string; contractMd: string; plan: Plan; spend: SpendGrant }, proof: Proof): Promise<ContractReview>;
}

/** An agent runner whose `run` takes the proof of the guard (dossier-proof.ts): an adapter (`AgentRunner`) is assignable, a call without the proof is not. */
export type GuardedAgent = Omit<AgentRunner, "run"> & { run(input: RunInput, proof: Proof): Promise<RunResult> };

/** What `kiln run` ended with. `done` means every plan step is done and the head passed verify (a person reviews the branch). */
export type EndStatus = "done" | "blocked" | "paused";

export type TaskEnd = {
  status: EndStatus;
  /** Stable machine reason: `max_runs`, `max_attempts`, `max_infra_retries`, `budget`, `env_error`, `policy`, ... */
  reason: string;
  detail: CleanText;
};

export type RunConfig = {
  project: Project;
  task: Task;
  limits: ResolvedLimits;
  /** The SHA of the base branch the task starts from, and the one skills and project.yaml are read at (P10). */
  baseSha: string;
  /** `refs/heads/kiln/<name>` in engine.git, and the remote branch pushed. */
  ref: string;
  /** The remote the branch is pushed to (a path or https URL). */
  remoteUrl: string;
  /** Steps one run may finish (K): the brief says it and the plan was checked against it. */
  stepsPerRun: number;
  /** Where Kiln's own kit lives (skills, scanner). */
  kitDir: string;
};

export type PrepareInput = {
  /** The commit to check out: the task branch head, or the base SHA for the first run. */
  sha: string;
  /** The base BRANCH name (the mirror is published again from it when it lacks `sha`). */
  base: string;
  role: "implement" | "plan";
  runtime: "claude" | "codex";
  /** `commands.setup`, run before spawn (spec 7.4 rule 2b). Undefined for a plan run: the planner only reads. */
  setup: string | undefined;
};

export type PrepareResult =
  | { ok: true; steps: string[]; restored: string[] }
  | { ok: false; kind: "setup_failed" | "guardrail"; detail: string; steps: string[] };

/** Everything that touches the slot's containers, for one task. A fake replaces it in unit tests. */
export interface Workspace {
  /** Start the runner (verify leaves it stopped), clone at `sha`, then rule 2 steps a to f of spec 7.4. */
  prepare(input: PrepareInput): Promise<PrepareResult>;
  /** The slot this task runs in (named in the assignment record, so recovery after a crash can find it). */
  readonly slot: { projectId: string; slotId: string };
  /** Starts the agent CLI in the runner. */
  readonly agentExec: ExecFn;
  /** Where the agent finds the settings file and handoff schema inside the runner. */
  readonly paths: { cwd: string; settings: string; schema: string; planSchema: string; home: string; codexHome: string };
  /**
   * Paths (at most a few hundred) that differ from the commit the workspace was made at: changed, added or deleted.
   * Only a warning signal for a plan run (the workspace is untrusted, so the answer can be wrong); the plan stage
   * never checkpoints, so nothing depends on it.
   */
  changedFiles(): Promise<string[]>;
  checkpoint(req: CheckpointRequest): Promise<CheckpointResult>;
  /** Push a head that engine.git already holds (a checkpoint whose push failed or never ran): the shared push routine, no container needed. */
  push(req: CheckpointRequest, head: string): Promise<PushResult>;
  /** The only kind of result the loop accepts is one that `verifyGraded` made (spec 2, P10): the type cannot be made anywhere else. */
  verify(sha: string, verifyId: string): Promise<GradedVerify>;
  destroy(): Promise<void>;
}

/** Finalize (spec 4.1): the port that opens the draft PR after an accept. See `finalize.ts`. */
export type { FinalizePort } from "./finalize.ts";

/** What the table, the end of a task and the blocked summary read: the task, its store and the redaction env. */
export type TaskDeps = Pick<RunDeps, "cfg" | "store" | "agentEnv" | "onEvent">;

export type RunDeps = {
  cfg: RunConfig;
  store: FencedStore;
  git: ProjectGit;
  home: string;
  dossier: Dossier;
  workspace: Workspace;
  /** Builds the agent runner on the transport the loop gives it (the workspace's exec, tapped to record the stream). */
  makeAgent: (exec: ExecFn) => GuardedAgent;
  /** Absolute path of the handoff schema on the host (Claude reads it there). */
  hostSchemaPath: string;
  /** Same for the plan schema (a plan run). */
  hostPlanSchemaPath: string;
  /** Explicit env of the agent process (the model key). Never `process.env`. */
  agentEnv: Readonly<Record<string, string>>;
  baseReader: BaseReader;
  kitReader: BaseReader;
  scanner: { modulePath: string; exportName: string; allow?: unknown };
  /** Present for an https remote (the GitHub App token provider). A local remote needs none. */
  tokenProvider?: TokenProvider;
  /** Spec 7.2: a set switch stops the next spawn. */
  activeSwitch: () => SwitchInfo | undefined;
  /** The scheduler's `RunContext.signal`: shutdown, stall, lost lease. The agent, the verify and the evaluation stop within the scheduler's grace time, and nothing is written after. */
  signal?: AbortSignal;
  /** The scheduler's `RunContext.event`: called for every event the loop writes (an agent line, a verdict) and every 30 s while a verify or an evaluation runs. */
  onEvent?: () => void;
  /** Absent: the loop ends at the accept. Present: Finalize opens the draft PR and links it in the tracker. */
  finalize?: import("./finalize.ts").FinalizePort;
  sleep: (ms: number) => Promise<void>;
  /** Calls `fn` every `ms` until the returned function is called (the keepalive of a long step). Absent: a real interval. */
  every?: (ms: number, fn: () => void) => () => void;
  /** Milliseconds, monotonic enough for deadlines. */
  now: () => number;
  clock: () => Date;
  /** Engine start: sweepQuarantine, then recoverCrashedRuns (owner notes on PR #67 and #71). */
  startup: () => Promise<RecoveryReport>;
  tmpDir: string;
  /** Absent: the task cannot pass EVALUATING and ends BLOCKED (config). */
  evaluator?: EvaluatorPort;
  /** Runs the same `setup` again on a clean container at a given commit (recovery/, spec 4.4). Absent: a setup failure blocks as in week 1. */
  setupRunner?: SetupRunner;
  /** The same, for the app sequence of the evaluator (setup, setup-generate, start, healthcheck). Absent: `app_failed` blocks, unclassified. */
  appSetupRunner?: SetupRunner;
};
