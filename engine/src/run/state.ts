import { lastAccept } from "../pr/review-events.ts";
import { AgentInputError } from "../adapters/agent/index.ts";
import { RunAborted } from "./abort.ts";
import { DossierTampered } from "./dossier-tampered.ts";
import type { FencedStore } from "./fenced-store.ts";
import { applyTransition, baseContext, decide, taskView } from "../state/index.ts";
import type { DecideContext, Transition } from "../state/index.ts";
import { spentUsd } from "./limits.ts";
import { cleanFor, cleanPlain, redactorOf, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { isConfigError, isPolicyError } from "../checkpoint/index.ts";
import type { Store, StoreEvent } from "../store/index.ts";
import { PrError } from "../pr/index.ts";
import { StoreError } from "../store/index.ts";
import { assertKnownReason } from "./failure-class.ts";
import { gradingFailureKind } from "./grading-errors.ts";
import type { RunDeps, TaskDeps, TaskEnd } from "./types.ts";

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
function lastBlockClass(d: TaskDeps): string {
  const e = d.store.listEvents(d.cfg.task.task_id).filter((x) => x.type === "task.transition" && (x.payload as { to?: string }).to === "BLOCKED").at(-1);
  return (e?.payload as { failure_class?: string } | undefined)?.failure_class ?? "policy";
}

/**
 * Records the end of a task. `blocked` moves the task to BLOCKED through the table (a ceiling the table already hit has
 * moved it: only the event with the reason and the failure class is written); `done` only writes its event, because the
 * state (PR_OPEN) was set by the `accept` transition. `paused` changes nothing.
 */
export function recordEnd(d: TaskDeps, end: TaskEnd): TaskEnd {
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

/** The ONE answer to "is this cycle of the task finished" for every reader of `task.completed`: a completion counts only after the last time the task came to PR_OPEN (spec 4.2: a request for changes starts a new cycle). */
export const cycleFinished = (events: readonly StoreEvent[]): boolean => {
  const since = lastAccept(events);
  return events.some((x) => x.seq > since && x.type === TASK_COMPLETED);
};

/** The end a task already has in the store, so running it again does not spawn anything. Reads the transition event when `task.blocked` was not written (a crash between the two). */
export function storedEnd(store: Pick<Store, "getTask" | "listEvents">, taskId: string): TaskEnd | undefined {
  const status = store.getTask(taskId)?.status;
  const done = status === "PR_OPEN" || status === "AWAIT_HUMAN";
  if (status !== "BLOCKED" && !done) return undefined;
  const events = store.listEvents(taskId);
  // A `task.completed` of an earlier cycle is not the end of this one: after a request for changes (spec 4.2) the task comes to PR_OPEN again with a new head.
  const since = done ? lastAccept(events) : 0;
  const e = events.filter((x) => x.seq > since && x.type === (done ? TASK_COMPLETED : TASK_BLOCKED)).at(-1);
  // PR_OPEN without `task.completed`: the evaluator accepted, Finalize has not finished (a crash, or the next turn): not an end yet.
  if (e === undefined && status === "PR_OPEN") return undefined;
  if (e === undefined && !done) {
    const t = events.filter((x) => x.type === "task.transition" && (x.payload as { to?: string }).to === "BLOCKED").at(-1)?.payload as { reason?: string; detail?: string } | undefined;
    return { status: "blocked", reason: t?.reason ?? "unknown", detail: cleanPlain(t?.detail ?? "", 2000) };
  }
  const p = (e?.payload ?? {}) as { reason?: string; detail?: string };
  return { status: done ? "done" : "blocked", reason: p.reason ?? "unknown", detail: cleanPlain(p.detail ?? "", 2000) };
}

/** Finish a run unless it is already finished (an error path can arrive here after the normal one). */
export function closeRun(store: FencedStore, runId: number, outcome: string): void {
  if (store.getRun(runId)?.endedAt === null) store.finishRun(runId, outcome);
}

// LEASE_LOST and LOCK_LOST: the worker no longer has the right to write. Not a failure of the task: it propagates, the next worker goes on from the recorded state.
const BUG_CODES = new Set<string>(["INVALID_ARGUMENT", "TASK_NOT_FOUND", "RUN_NOT_FOUND", "TASK_EXISTS", "SCHEMA_TOO_NEW", "LEASE_LOST", "LOCK_LOST"]);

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
  if (e instanceof PrError) return { kind: e.kind, message }; // every PrError code has its class in the type (pr/errors.ts)
  if (isPolicyError(e) || e instanceof DossierTampered) return { kind: "policy", message };
  if (isConfigError(e)) return { kind: "config", message };
  const graded = gradingFailureKind(e);
  if (graded !== undefined) return { kind: graded, message };
  const code = (e as { code?: unknown } | null)?.code;
  const bug = e instanceof RunAborted || e instanceof AgentInputError || e instanceof TypeError || e instanceof RangeError || code === "ERR_ASSERTION"
    || (e instanceof StoreError && BUG_CODES.has(e.code));
  return { kind: bug ? "bug" : "infra", message };
}

// The ONLY functions of run/ that write to the store (`writeEvent`, `writeHandoff`, `closeRun`, `move`): a ratchet
// (test/ratchet/scheduler-ratchets.test.ts) lists this file as the one direct writer, so every other file of run/ goes through
// here, where the fenced store of the deps (see run/fenced-store.ts) checks the lease or the lock on each write.

/** Append an event of this task (or of the `taskId` given). */
export const writeEvent = (d: Pick<RunDeps, "store"> & Partial<Pick<RunDeps, "cfg" | "onEvent">>, input: { taskId?: string; runId?: number; type: string; payload?: unknown }): void => {
  const taskId = input.taskId ?? d.cfg?.task.task_id;
  if (taskId === undefined) throw new RangeError("writeEvent needs a taskId");
  d.store.appendEvent({ ...input, taskId });
  d.onEvent?.();
};

/** Record a handoff row of this task. */
export const writeHandoff = (d: Pick<RunDeps, "store" | "cfg">, input: { number: number; runId: number; path: string; checksum: string }): void => {
  d.store.recordHandoff({ taskId: d.cfg.task.task_id, ...input });
};

/** Facts of the decision that the loop knows and the table's guards read. */
export type Facts = Partial<Pick<DecideContext, "newStepsDone" | "oopsUsed" | "contractObjectedBefore" | "skipsPlan" | "depsSatisfied" | "everClaimed">>;

/** decide() refused the event: a bug of the loop (it asked for a transition the table does not have), never a failure of the task. */
export class TransitionRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TransitionRefused";
    this.code = code;
  }
}

/**
 * The only way run/ changes the state of its task (spec 4.2): decide from the table, then write state, counters and
 * the `task.transition` event in one transaction. The task is read here, after the last run reservation, so the
 * decision is made on the row that is written. Ceilings are applied by the table: the result may be BLOCKED.
 */
export function move(d: TaskDeps, event: string, facts: Facts = {}, detail?: CleanText): Transition {
  const id = d.cfg.task.task_id;
  const task = d.store.getTask(id);
  if (task === undefined) throw new TransitionRefused("no-task", `task ${id} is not in the store`);
  const l = d.cfg.limits;
  const ctx: DecideContext = {
    ...baseContext({ maxAttempts: l.max_attempts, maxInfra: l.max_infra_retries, maxMergeLaps: l.max_merge_laps }, redactorOf(d.agentEnv)),
    budgetExhausted: spentUsd(d.store, d.cfg, id) >= l.task_budget_usd, ...facts,
  };
  const seen = taskView(task);
  const r = decide(seen, { name: event, ...(detail === undefined ? {} : { detail }) }, ctx);
  if (r.kind === "refused") throw new TransitionRefused(r.code, `${event} from ${task.status}${task.stage === null ? "" : `[${task.stage}]`}: ${r.message}`);
  applyTransition(d.store, id, seen, r);
  return r;
}

/** Try an event; undefined when the table has no such row for the current position (used where the position may differ, e.g. a week 1 row). */
export function tryMove(d: TaskDeps, event: string, facts: Facts = {}, detail?: CleanText): Transition | undefined {
  try {
    return move(d, event, facts, detail);
  } catch (e) {
    if (e instanceof TransitionRefused) return undefined;
    throw e;
  }
}
