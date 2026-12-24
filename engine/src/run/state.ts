import { AgentInputError } from "../adapters/agent/index.ts";
import { cleanFor, cleanPlain, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { isConfigError, isPolicyError } from "../checkpoint/index.ts";
import type { Store } from "../store/index.ts";
import { StoreError } from "../store/index.ts";
import { assertKnownReason } from "./failure-class.ts";
import { TransitionRefused, tryMove } from "./transition.ts";
import type { Facts } from "./transition.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

export const TASK_BLOCKED = "task.blocked";
export const TASK_COMPLETED = "task.completed";

const CEILING_REASONS = new Set(["max_attempts", "max_runs", "max_infra_retries", "budget"]);

/** The table event that blocks the task for a run/ reason. Reasons without a row of their own go through `policy-violation` with the real cause in the detail. */
function blockEvent(reason: string, status: string, stage: string | null): { event: string; facts: Facts } {
  if (CEILING_REASONS.has(reason)) return { event: "limit-check", facts: {} };
  if (reason === "handoff_blocked" && status === "RUNNING") return { event: "blocked", facts: {} };
  if (reason === "setup_failed" && (status === "PREPARING" || status === "EVALUATING" || stage === "implement")) return { event: "setup-fail-env", facts: { oopsUsed: true } };
  if (reason === "app_failed") return { event: "setup-fail-env", facts: { oopsUsed: true } };
  if (reason === "evaluator_tampered") return { event: "evaluator-tampered", facts: {} };
  return { event: "policy-violation", facts: {} };
}

/** The failure_class of the last transition into BLOCKED (state/ guarantees it is there). */
function lastBlockClass(d: RunDeps): string {
  const e = d.store.listEvents(d.cfg.task.task_id).filter((x) => x.type === "task.transition" && (x.payload as { to?: string }).to === "BLOCKED").at(-1);
  return (e?.payload as { failure_class?: string } | undefined)?.failure_class ?? "policy";
}

/**
 * Records the end of a task. `blocked` moves the task to BLOCKED through the table (a ceiling the table already hit has
 * moved it: only the event with the reason and the failure class is written); `done` only writes its event, because the
 * state (PR_OPEN) was set by the `accept` transition. `paused` changes nothing.
 */
export function recordEnd(d: RunDeps, end: TaskEnd): TaskEnd {
  const taskId = d.cfg.task.task_id;
  if (end.status === "blocked") {
    assertKnownReason(end.reason);
    const t = d.store.getTask(taskId)!;
    let failureClass = lastBlockClass(d);
    if (t.status !== "BLOCKED") {
      const { event, facts } = blockEvent(end.reason, t.status, t.stage);
      const detail = say`${word(end.reason)}: ${end.detail}`;
      let r = tryMove(d, event, facts, detail);
      if (r === undefined && event !== "policy-violation") r = tryMove(d, "policy-violation", {}, detail);
      if (r === undefined || r.to !== "BLOCKED") throw new TransitionRefused("not-blocked", `could not block the task from ${t.status}`);
      failureClass = r.failureClass;
    }
    d.store.appendEvent({ taskId, type: TASK_BLOCKED, payload: { reason: end.reason, failure_class: failureClass, detail: end.detail } });
  } else if (end.status === "done") {
    d.store.appendEvent({ taskId, type: TASK_COMPLETED, payload: { reason: end.reason, detail: end.detail } });
  }
  return end;
}

/** The end a task already has in the store, so running it again does not spawn anything. Reads the transition event when `task.blocked` was not written (a crash between the two). */
export function storedEnd(store: Pick<Store, "getTask" | "listEvents">, taskId: string): TaskEnd | undefined {
  const status = store.getTask(taskId)?.status;
  const done = status === "PR_OPEN" || status === "AWAIT_HUMAN";
  if (status !== "BLOCKED" && !done) return undefined;
  const events = store.listEvents(taskId);
  const e = events.filter((x) => x.type === (done ? TASK_COMPLETED : TASK_BLOCKED)).at(-1);
  if (e === undefined && !done) {
    const t = events.filter((x) => x.type === "task.transition" && (x.payload as { to?: string }).to === "BLOCKED").at(-1)?.payload as { reason?: string; detail?: string } | undefined;
    return { status: "blocked", reason: t?.reason ?? "unknown", detail: cleanPlain(t?.detail ?? "", 2000) };
  }
  const p = (e?.payload ?? {}) as { reason?: string; detail?: string };
  return { status: done ? "done" : "blocked", reason: p.reason ?? "unknown", detail: cleanPlain(p.detail ?? "", 2000) };
}

/** Finish a run unless it is already finished (an error path can arrive here after the normal one). */
export function closeRun(store: Store, runId: number, outcome: string): void {
  if (store.getRun(runId)?.endedAt === null) store.finishRun(runId, outcome);
}

const BUG_CODES = new Set<string>(["INVALID_ARGUMENT", "TASK_NOT_FOUND", "RUN_NOT_FOUND", "TASK_EXISTS", "SCHEMA_TOO_NEW"]);

export type Failure = { kind: "policy" | "config" | "infra" | "bug"; message: string };

/**
 * Sorts an error thrown inside a run. Policy (hostile or corrupt content) and config (a wrong ref, argument or token setup of the engine) block the task, each with its own reason. A mistake of the
 * engine itself (wrong argument, failed assertion, store constraint) is a bug and propagates. Everything else
 * (docker, git, disk, verify infrastructure, a push that failed) is infrastructure: retried with backoff, and
 * bounded by `max_infra_retries`, so an agent that fakes such an error cannot make the loop retry forever.
 */
/** `classifyError` with the message cleaned (sanitize, redact, cut): the only form that may be stored, shown or counted. */
export function classifyFor(d: Pick<RunDeps, "agentEnv">, e: unknown): { kind: Failure["kind"]; message: CleanText } {
  const f = classifyError(e);
  return { kind: f.kind, message: cleanFor(d, f.message, 500) };
}

export function classifyError(e: unknown): Failure {
  const message = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 500) : String(e).slice(0, 500);
  if (isPolicyError(e)) return { kind: "policy", message };
  if (isConfigError(e)) return { kind: "config", message };
  const code = (e as { code?: unknown } | null)?.code;
  const bug = e instanceof AgentInputError || e instanceof TypeError || e instanceof RangeError || code === "ERR_ASSERTION"
    || (e instanceof StoreError && BUG_CODES.has(e.code));
  return { kind: bug ? "bug" : "infra", message };
}
