import { ContractError, loadHandoff, loadPlan } from "../../contract/index.ts";
import type { Handoff, Plan, Task } from "../../contract/index.ts";
import type { Supervised } from "./supervise.ts";
import type { BudgetEnforcement, ExitReason, RunResult, Stage } from "./types.ts";

export const MAX_RAW_HANDOFF_CHARS = 16 * 1024;
export const MAX_DETAIL_CHARS = 500;
const capDetail = (text: string): string => (text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS - 3)}...` : text);
const SANDBOX_MESSAGE =
  "Codex sandbox cannot start in this container (bwrap: No permissions to create a new namespace); this is an environment problem, use danger-full-access or a seccomp profile that allows namespaces";

export type OutcomeContext = {
  /** `plan` reads the final message as a Plan (needs `task`); every other stage reads a Handoff. */
  stage: Stage;
  task?: Task;
  taskId: string;
  runId: string;
  budgetUsd: number;
  enforcement: BudgetEnforcement;
  redact: (text: string) => string;
};

type Decision = { exitReason: ExitReason; detail?: string; handoff?: Handoff; rawHandoff?: string; plan?: Plan; rawPlan?: string };

type Read = { handoff?: Handoff; plan?: Plan; raw?: string; why?: string; dropped: number };

function readHandoff(raw: string | undefined, ctx: OutcomeContext): Read {
  // Before the parse: a valid handoff or plan is stored and goes into the next brief, so it must not carry a key either.
  const text = raw === undefined ? undefined : ctx.redact(raw);
  const what = ctx.stage === "plan" ? "plan" : "handoff";
  if (text === undefined || text.trim() === "") return { why: `the final event carried no ${what} text`, dropped: 0 };
  try {
    if (ctx.stage === "plan") return { plan: loadPlan(text, { task: ctx.task! }), dropped: 0 };
    const loaded = loadHandoff(text, { expectedTaskId: ctx.taskId, expectedRunId: ctx.runId });
    return { handoff: loaded.handoff, dropped: loaded.dropped.length };
  } catch (err) {
    const why = err instanceof ContractError ? err.message : `${what} could not be read`;
    return { raw: text.slice(0, MAX_RAW_HANDOFF_CHARS), why: ctx.redact(why), dropped: 0 };
  }
}

const STOP_TO_REASON = {
  timed_out: "timed_out",
  stalled: "stalled",
  aborted: "aborted",
  budget_exceeded: "budget_exceeded",
  too_large: "output_invalid",
  api_error: "api_error",
  rate_limited: "rate_limited",
} as const;

function decideWithoutFinal(sup: Supervised): Decision {
  const exit = sup.exit;
  if (sup.sandboxUnavailable) return { exitReason: "cli_start_failed", detail: SANDBOX_MESSAGE };
  if (exit?.startError !== undefined) return { exitReason: "cli_start_failed", detail: exit.startError };
  const code = exit?.code ?? null;
  if (code === 126 || code === 127) return { exitReason: "cli_start_failed", detail: `the CLI could not be executed (exit ${code})` };
  const validEvents = sup.eventCount - sup.invalid.oversized - sup.invalid.invalidUtf8 - sup.invalid.malformed - sup.invalid.truncated;
  if (validEvents <= 0 && code !== 0) {
    return { exitReason: "cli_start_failed", detail: `the CLI exited with ${code ?? exit?.signal ?? "no status"} before any event` };
  }
  if (code !== 0) {
    const retries = sup.retryEvents > 0 ? ` after ${sup.retryEvents} API retries` : "";
    return { exitReason: "api_error", detail: `the CLI exited with ${code ?? exit?.signal ?? "no status"}${retries} without a final event` };
  }
  return { exitReason: "output_invalid", detail: "the stream ended without a final event" };
}

/** What a read hands back, under the field names of the stage: a plan run has `plan`/`rawPlan`, every other stage `handoff`/`rawHandoff`. */
function outputOf(read: Read, ctx: OutcomeContext): Pick<Decision, "handoff" | "rawHandoff" | "plan" | "rawPlan"> {
  return ctx.stage === "plan" ? { plan: read.plan, rawPlan: read.raw } : { handoff: read.handoff, rawHandoff: read.raw };
}

function decideFinal(sup: Supervised, ctx: OutcomeContext, warnings: string[]): Decision {
  const final = sup.final;
  if (final === undefined) return decideWithoutFinal(sup);
  const message = final.message === undefined ? undefined : ctx.redact(final.message);
  const read = readHandoff(final.handoffText, ctx);
  if (read.dropped > 0) warnings.push(`${read.dropped} informational path(s) in the handoff were dropped`);
  const base = outputOf(read, ctx);
  const over = sup.costUsd !== undefined && sup.costUsd > ctx.budgetUsd;
  if (final.outcome === "budget" || over) {
    const spent = sup.costUsd === undefined ? "" : `: cost ${sup.costUsd.toFixed(4)} USD, budget ${ctx.budgetUsd} USD`;
    return { exitReason: "budget_exceeded", detail: `budget exceeded${spent}`, ...base };
  }
  if (final.outcome === "rate_limited") return { exitReason: "rate_limited", detail: message, ...base };
  if (final.outcome === "api_error") return { exitReason: "api_error", detail: message, ...base };
  if (final.outcome === "config_error") return { exitReason: "config_error", detail: message, ...base };
  if (final.outcome === "context_exceeded") return { exitReason: "context_exceeded", detail: message, ...base };
  if (final.outcome === "auth") return { exitReason: "cli_start_failed", detail: message ?? "authentication failed", ...base };
  if (final.outcome === "output_invalid") return { exitReason: "output_invalid", detail: message, ...base };
  if (read.handoff === undefined && read.plan === undefined) return { exitReason: "output_invalid", detail: `${ctx.stage === "plan" ? "plan" : "handoff"} invalid: ${read.why ?? ""}`, ...base };
  return { exitReason: "finished", ...(read.plan === undefined ? { handoff: read.handoff } : { plan: read.plan }) };
}

export function buildResult(sup: Supervised, ctx: OutcomeContext): RunResult {
  const warnings: string[] = [...sup.warnings];
  let d: Decision;
  if (sup.startError !== undefined) d = { exitReason: "cli_start_failed", detail: sup.startError };
  else if (sup.stop !== undefined) {
    const read = sup.final === undefined ? undefined : readHandoff(sup.final.handoffText, ctx);
    d = { exitReason: STOP_TO_REASON[sup.stop.reason], detail: capDetail(ctx.redact(sup.stop.detail)), ...(read === undefined ? {} : { handoff: read.handoff, plan: read.plan }) };
  } else d = decideFinal(sup, ctx, warnings);
  if (sup.sandboxUnavailable && d.exitReason === "finished") {
    warnings.push("the Codex sandbox could not start for some tool calls (bwrap namespace error); results may be unreliable");
  }
  if (!sup.exitConfirmed && sup.startError === undefined) warnings.push("the process had not exited after SIGKILL and the grace period");
  const inv = sup.invalid;
  const result: RunResult = {
    exitReason: d.exitReason,
    events: sup.events,
    eventCount: sup.eventCount,
    invalidLines: inv,
    linesAfterFinal: sup.linesAfterFinal,
    retryEvents: sup.retryEvents,
    budgetEnforcement: ctx.enforcement,
    exitCode: sup.exit?.code ?? null,
    signal: sup.exit?.signal ?? null,
    killed: sup.killed,
    exitConfirmed: sup.exitConfirmed,
    stderrTail: sup.stderr,
    warnings,
    durationMs: sup.durationMs,
  };
  if (d.detail !== undefined) result.detail = capDetail(ctx.redact(d.detail));
  if (d.handoff !== undefined) result.handoff = d.handoff;
  if (d.rawHandoff !== undefined) result.rawHandoff = d.rawHandoff;
  if (d.plan !== undefined) result.plan = d.plan;
  if (d.rawPlan !== undefined) result.rawPlan = d.rawPlan;
  if (sup.costUsd !== undefined) result.costUsd = sup.costUsd;
  if (sup.tokens !== undefined) result.tokens = sup.tokens;
  if (sup.sessionId !== undefined) result.sessionId = sup.sessionId;
  return result;
}
