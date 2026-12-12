import type { Handoff, Plan, Task } from "../../contract/index.ts";

export type Stage = Handoff["stage"];

/** The only two values Kiln ever passes to `codex exec -s`. Spec 7.2: never the bypass flag. */
export type CodexSandbox = "workspace-write" | "danger-full-access";

/** Injected so tests need no long sleeps. `setTimeout` returns an opaque handle for `clearTimeout`. */
export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** What the runner asks the transport to start. Issue #7 provides the real one (docker exec). */
export type ExecRequest = {
  argv: readonly string[];
  /** Exactly this environment and nothing else. */
  env: Readonly<Record<string, string>>;
  /** Written to the process stdin, then closed. The prompt only ever travels here. */
  stdin: string;
  cwd?: string;
};

export type ExecExit = {
  code: number | null;
  signal: string | null;
  /** The process could not be started at all (ENOENT, docker refused): an environment failure. */
  startError?: string;
};

export type ExecHandle = {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  /** Settles when the process has exited. Never rejects: failures go in `startError`. */
  exit: Promise<ExecExit>;
  /** Fire and forget. The runner escalates SIGTERM to SIGKILL itself. */
  kill(signal: "SIGTERM" | "SIGKILL"): void;
};

export type ExecFn = (request: ExecRequest) => Promise<ExecHandle>;

export type ExitReason =
  | "finished" // a final event arrived and the handoff is valid
  | "stalled" // no progress event within the stall timeout (infra)
  | "timed_out" // over timeoutMs (infra)
  | "budget_exceeded" // policy
  | "rate_limited" // infra
  | "api_error" // infra: API errors, retries exhausted, CLI crash after it had started
  | "cli_start_failed" // env: not installed, cannot authenticate, sandbox cannot start
  | "config_error" // env: unknown model or no access to it. An infra retry cannot cure it: stop
  | "context_exceeded" // the prompt or conversation does not fit the model: start a fresh run from a crash handoff and count an attempt
  | "output_invalid" // no usable final event or handoff
  | "aborted"; // the engine asked for the stop

export type Tokens = { input: number; cachedInput: number; output: number };

export type AgentEvent = {
  /** Milliseconds since the run started, from the injected clock. */
  at: number;
  kind: "init" | "progress" | "retry" | "rate_limit" | "final" | "other" | "invalid";
  /** The CLI's own event type, at most 64 characters. */
  type: string;
  /** At most 500 characters, secrets removed. */
  text?: string;
};

export type InvalidLines = {
  oversized: number;
  invalidUtf8: number;
  malformed: number;
  /** The stream ended in the middle of a line. */
  truncated: number;
};

export type BudgetEnforcement =
  | "cli" // the CLI stops itself (--max-budget-usd) and the engine double-checks the reported cost
  | "usage-pricing" // engine computes cost from reported tokens and caller prices, checked as usage arrives
  | "none"; // nothing enforces it: only timeoutMs bounds the spend

export type RunResult = {
  exitReason: ExitReason;
  /** Why, in words. At most 500 characters, no env value. */
  detail?: string;
  /** Present when exitReason is finished, and also when a valid handoff arrived before a budget stop. */
  handoff?: Handoff;
  /** Stage `plan` only: the plan the planner returned, loaded with the contract module's plan loader (schema, size limit, task id). */
  plan?: Plan;
  /**
   * The unparsed handoff text when it was missing or invalid. Secrets masked, at most 16 KiB.
   * The brief is not a secret (the engine stores it) but a CLI may echo it: every free-text field of the result is
   * capped (detail 500 characters, event text 500, 200 events, stderrTail 4 KiB, rawHandoff 16 KiB) so ticket text
   * cannot flood logs.
   */
  rawHandoff?: string;
  /** Stage `plan`: the unparsed final message when it was not a valid plan. Same masking and limit as `rawHandoff`. */
  rawPlan?: string;
  /** Tail of the normalized stream (at most 200 events) for the crash handoff (spec 5.5). */
  events: AgentEvent[];
  eventCount: number;
  invalidLines: InvalidLines;
  /** Complete lines received after the final event. Ignored. */
  linesAfterFinal: number;
  /** Retry events seen in the run. They never reset the stall timer. */
  retryEvents: number;
  costUsd?: number;
  tokens?: Tokens;
  sessionId?: string;
  budgetEnforcement: BudgetEnforcement;
  exitCode: number | null;
  signal: string | null;
  /** The process was sent a kill (stop reason, or it lingered after the final event). */
  killed: boolean;
  /** false: the process still had not exited after SIGKILL plus the grace period. */
  exitConfirmed: boolean;
  stderrTail: string;
  warnings: string[];
  durationMs: number;
};

export type RunInput = {
  /** Working directory as seen where the CLI runs (inside the container). */
  cwd: string;
  /** The prompt. Sent on stdin. */
  brief: string;
  stage: Stage;
  /** Handoff JSON Schema. Claude: read by the engine and passed inline. Codex: passed as a path, so it must exist where the CLI runs. */
  schemaPath: string;
  model: string;
  budgetUsd: number;
  timeoutMs: number;
  /** Claude only: `--settings`, a path where the CLI runs. */
  settingsPath: string;
  /** Explicit environment for the process. Keys (model API key) go here and nowhere else. */
  env: Readonly<Record<string, string>>;
  /** Stage `plan` only (required there): the task the plan is checked against, with `loadPlan`. */
  task?: Task;
  /** Expected identity of the handoff (loadHandoff checks them). */
  taskId: string;
  runId: string;
  /** No progress event for this long: stop. Default 5 minutes (spec 4.3). */
  stallTimeoutMs?: number;
  /** The engine aborts the run (kill switch, lease lost). */
  signal?: AbortSignal;
  /** Claude only. */
  sessionId?: string;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  mcpConfigPath?: string;
  appendSystemPrompt?: string;
};

export interface AgentRunner {
  readonly runtime: "claude" | "codex";
  run(input: RunInput): Promise<RunResult>;
}

/** Thrown only for programmer errors in the input (bad flag value, non-positive budget). CLI and agent failures are results. */
export class AgentInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentInputError";
  }
}
