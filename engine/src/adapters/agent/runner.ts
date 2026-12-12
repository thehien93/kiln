import { buildClaudeArgv, buildCodexArgv, CODEX_SANDBOXES } from "./args.ts";
import { createClaudeParser } from "./claude-events.ts";
import { codexCostUsd, createCodexParser } from "./codex-events.ts";
import type { CodexPricing } from "./codex-events.ts";
import { buildResult } from "./outcome.ts";
import type { EventParser } from "./parsed.ts";
import { makeRedactor } from "./redact.ts";
import { supervise } from "./supervise.ts";
import { AgentInputError } from "./types.ts";
import type { AgentRunner, BudgetEnforcement, Clock, CodexSandbox, ExecFn, RunInput, RunResult, Tokens } from "./types.ts";

export const DEFAULT_STALL_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_KILL_GRACE_MS = 5000;
export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_STREAM_BYTES = 64 * 1024 * 1024;

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export type RunnerOptions = {
  exec: ExecFn;
  clock?: Clock;
  /** The CLI program name inside the container. */
  binary?: string;
  killGraceMs?: number;
  maxLineBytes?: number;
  maxStreamBytes?: number;
};

export type ClaudeRunnerOptions = RunnerOptions & {
  /** Reads the schema file on the engine side (it is passed inline). Default: fs. */
  readFile?: (path: string) => string;
};

/**
 * Codex reports no cost and has no budget flag, and token usage arrives only with `turn.completed`.
 * `usage-pricing`: cost is computed from tokens with the caller's prices and checked when usage arrives
 * (after the turn, so it cannot cut a run short). `unenforced`: nothing checks it, only timeoutMs bounds spend.
 * The result's `budgetEnforcement` says which one applied.
 */
export type CodexBudget = { kind: "usage-pricing"; pricing: CodexPricing } | { kind: "unenforced" };

export type CodexRunnerOptions = RunnerOptions & {
  /** Typed on purpose: no other value can reach `-s`. */
  sandbox: CodexSandbox;
  budget: CodexBudget;
};

type Plan = {
  argv: string[];
  parser: EventParser;
  enforcement: BudgetEnforcement;
  costOf?: (t: Tokens) => number | undefined;
};

async function execute(input: RunInput, o: RunnerOptions, plan: Plan): Promise<RunResult> {
  if (input.stage === "plan" && input.task === undefined) throw new AgentInputError("a plan run needs the task its plan is checked against");
  const stallMs = input.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  if (!Number.isSafeInteger(stallMs) || stallMs < 1) throw new AgentInputError("stallTimeoutMs must be a positive integer");
  for (const [k, v] of Object.entries(input.env)) {
    if (typeof v !== "string" || k === "" || k.includes("=") || k.includes("\0")) throw new AgentInputError("env must map names to strings");
  }
  const redact = makeRedactor(input.env);
  const supervised = await supervise({
    exec: o.exec,
    request: { argv: plan.argv, env: input.env, stdin: input.brief, cwd: input.cwd },
    parser: plan.parser,
    clock: o.clock ?? systemClock,
    timeoutMs: input.timeoutMs,
    stallMs,
    killGraceMs: o.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    maxLineBytes: o.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
    maxStreamBytes: o.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES,
    budgetUsd: input.budgetUsd,
    costOf: plan.costOf,
    signal: input.signal,
    redact,
  });
  return buildResult(supervised, {
    stage: input.stage,
    task: input.task,
    taskId: input.taskId,
    runId: input.runId,
    budgetUsd: input.budgetUsd,
    enforcement: plan.enforcement,
    redact,
  });
}

export function createClaudeRunner(o: ClaudeRunnerOptions): AgentRunner {
  return {
    runtime: "claude",
    run: (input) =>
      execute(input, o, {
        argv: buildClaudeArgv(input, o.binary, o.readFile),
        parser: createClaudeParser(),
        enforcement: "cli",
      }),
  };
}

export function createCodexRunner(o: CodexRunnerOptions): AgentRunner {
  if (!CODEX_SANDBOXES.includes(o.sandbox)) throw new AgentInputError("sandbox must be workspace-write or danger-full-access");
  const pricing = o.budget.kind === "usage-pricing" ? o.budget.pricing : undefined;
  return {
    runtime: "codex",
    run: (input) =>
      execute(input, o, {
        argv: buildCodexArgv(input, o.sandbox, o.binary),
        parser: createCodexParser(),
        enforcement: pricing === undefined ? "none" : "usage-pricing",
        costOf: pricing === undefined ? undefined : (t) => codexCostUsd(t, pricing),
      }),
  };
}
