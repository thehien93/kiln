import { stringify } from "yaml";
import { maySpawn, reserveWithBudget } from "../budget/index.ts";
import type { ResolvedLimits } from "../contract/index.ts";
import { writeTaskYamlBeforeClaim } from "../dossier/index.ts";
import type { SwitchInfo } from "../run/switches.ts";
import { baseContext, decide, applyTransition, taskView } from "../state/index.ts";
import { StoreError, listTasks } from "../store/index.ts";
import type { Store, Task } from "../store/index.ts";
import type { TrackerAdapter } from "../tracker/types.ts";
import { redact as redactText } from "../workspace/env.ts";
import { ModelCallError, usageUsd } from "./anthropic.ts";
import type { ReadinessModel } from "./anthropic.ts";
import { taskIdOf } from "./contract.ts";
import {
  FAILURES_BEFORE_SIGNAL, MAX_DRIVER_EVENTS, MAX_PAID_FAILURES, PARK_MS, RUN_ROLE, T_ANSWER, T_FAILED, T_PARKED, T_SEEN, backoffMs, everClaimed, failuresSince, lastSeen, paidFailures, storedAnswer,
} from "./driver-events.ts";
import type { FailureKind } from "./driver-events.ts";
import { readinessAnswerKey } from "./driver-keys.ts";
import { IntakeError } from "./errors.ts";
import { contentHash, gateFingerprint } from "./hash.ts";
import { intakeTicket } from "./intake.ts";
import type { IntakeResult } from "./intake.ts";
import { parseReadinessAnswer } from "./llm.ts";
import type { ReadinessLlm } from "./llm.ts";
import { parseTicket } from "./parse.ts";
import { readTicketSnapshot } from "./snapshot.ts";
import type { RiskPolicy } from "./types.ts";

export const DEFAULT_MAX_TICKETS = 25;
export const DEFAULT_MAX_PAID_CALLS = 10;
/** Most INTAKE rows of a project that one pass reads before it orders them. */
export const MAX_CANDIDATES = 500;

export type IntakeSignal = { kind: "intake-failing" | "intake-parked"; taskId: string; detail: string };

export type IntakePassDeps = {
  store: Store;
  tracker: TrackerAdapter;
  /** KILN_HOME: where the dossier is. */
  home: string;
  project: string;
  limits: ResolvedLimits;
  policy: RiskPolicy;
  model: ReadinessModel;
  /** The model id of the evaluate role: part of the key of a stored answer. */
  modelName: string;
  clock: () => Date;
  /** Every secret the engine holds (L118): none reaches a comment, an event or the report. */
  secrets: readonly string[];
  activeSwitch: () => SwitchInfo | undefined;
  signal: (s: IntakeSignal) => void;
  /** Tickets looked at in one pass (new ones adopted plus rows in INTAKE). Default 25. */
  maxTickets?: number;
  /** Paid model calls in one pass. Default 10. */
  maxPaidCalls?: number;
};

export type TaskOutcome =
  | { taskId: string; outcome: "queued" | "needs-clarification"; paid: boolean }
  | { taskId: string; outcome: "waiting"; reason: string }
  | { taskId: string; outcome: "skipped"; reason: string }
  /** `cause` tells the failures apart for a person: `http 429`, `http 529`, `truncated` (max_tokens), `refused`, `timeout`, `bad-answer`... */
  | { taskId: string; outcome: "failed"; kind: FailureKind; count: number; cause?: string };

/** Data for the caller (`kiln start`): nothing here is thrown for one bad ticket. */
export type IntakePassReport = {
  listError?: string;
  /** More tickets or rows than the pass looks at: the next pass sees the rest. Never silent. */
  truncated: boolean;
  adopted: string[];
  results: TaskOutcome[];
  paidCalls: number;
  /** Judged from a stored answer: no call. */
  replayed: number;
};

/** The lock of the task was lost (another process holds it now): nothing more is paid for, posted or written by this pass. */
class LockLost extends Error {
  constructor() { super("the task lock was lost"); this.name = "LockLost"; }
}

const errName = (e: unknown): string => (e instanceof Error ? e.name : "error");

type Wait = { reason: string };
/** What the model closure learned, outside the throw that `askReadiness` turns into one generic error. */
type Box = { wait?: Wait; error?: ModelCallError; paid: boolean; replayed: boolean };

function stateLimits(l: ResolvedLimits): { maxAttempts: number; maxInfra: number; maxMergeLaps: number } {
  return { maxAttempts: l.max_attempts, maxInfra: l.max_infra_retries, maxMergeLaps: l.max_merge_laps };
}

/**
 * The model, with the budget in front of it. Lessons U and O: the reservation is made here, inside the call, and only when
 * the gate refused nothing (the ticket the readiness gate refused never reaches this code). The amount must cover the
 * upper limit of THIS request: a partial grant cannot be honoured by an HTTP call, so it waits instead.
 */
function guardedLlm(d: IntakePassDeps, task: Task, hash: string, events: ReturnType<Store["listEvents"]>, box: Box, calls: { left: number }, signal: AbortSignal): ReadinessLlm {
  return async (req) => {
    const stored = storedAnswer(events, hash, d.modelName);
    if (stored !== undefined) { box.replayed = true; return stored; }
    const fail = (w: string): never => { box.wait = { reason: w }; throw new IntakeError("READINESS_LLM_FAILED", "waiting"); };
    if (signal.aborted) throw new LockLost();
    if (calls.left <= 0) return fail("call-limit");
    const pf = paidFailures(events, hash);
    if (pf.count >= MAX_PAID_FAILURES && pf.lastAt !== undefined && d.clock().getTime() < Date.parse(pf.lastAt) + PARK_MS) {
      return fail(`parked: ${pf.count} paid calls failed for this text; edit the ticket to try again at once, or it is tried again a day after the last failure`);
    }
    const upper = d.model.upperBoundUsd(req);
    const spawn = { store: d.store, limits: d.limits, project: d.project, taskId: task.id, now: d.clock(), activeSwitch: d.activeSwitch };
    const pre = maySpawn(spawn);
    if (!pre.allowed) return fail(`${pre.reason}: ${pre.detail}`);
    if (pre.reservedUsd < upper) return fail(`budget: ${pre.reservedUsd.toFixed(4)} USD may be reserved, the call needs ${upper.toFixed(4)}`);
    let res;
    try {
      res = reserveWithBudget({ ...spawn, role: RUN_ROLE });
    } catch (e) {
      if (e instanceof StoreError && e.code === "MAX_RUNS_EXCEEDED") return fail("max-runs: the task has used all its runs");
      throw e;
    }
    if (!res.allowed) return fail(`${res.reason}: ${res.detail}`);
    const run = res.run;
    if (res.decision.reservedUsd < upper) {
      // The budget shrank between the question and the reservation (another process). Nothing was sent: it costs nothing.
      d.store.transaction(() => { d.store.appendEvent({ taskId: task.id, runId: run.id, type: "run.cost", payload: { usd: 0 } }); d.store.finishRun(run.id, "not-called"); });
      return fail("budget: the reservation was smaller than the call needs");
    }
    if (signal.aborted) {
      d.store.transaction(() => { d.store.appendEvent({ taskId: task.id, runId: run.id, type: "run.cost", payload: { usd: 0 } }); d.store.finishRun(run.id, "not-called"); });
      throw new LockLost();
    }
    calls.left -= 1;
    box.paid = true;
    let answer;
    try {
      answer = await d.model.call(req, { runId: run.id, reservedUsd: res.decision.reservedUsd }, signal);
    } catch (e) {
      // No usage is known: no run.cost, so the whole reservation counts (spec 4.2, budget).
      d.store.finishRun(run.id, e instanceof ModelCallError ? `error-${e.kind}` : "error");
      box.error = e instanceof ModelCallError ? e : new ModelCallError("network");
      throw box.error;
    }
    return settle(d, task, run.id, hash, answer, box);
  };
}

/**
 * After the HTTP answer: the validated answer, its cost and the end of the run are ONE transaction. The window in which a
 * paid answer can be lost is between the HTTP response and this commit (a crash there): the run stays open, counts at its
 * whole reservation, and the next pass pays once more.
 */
function settle(d: IntakePassDeps, task: Task, runId: number, hash: string, answer: { text: string; usage?: { inputTokens: number; outputTokens: number } }, box: Box): string {
  let canonical: string | undefined;
  try {
    const a = parseReadinessAnswer(answer.text);
    canonical = JSON.stringify(a.ready ? { verdict: "ready", questions: [] } : { verdict: "needs-clarification", questions: a.questions });
  } catch (e) {
    box.error = new ModelCallError("bad-answer");
    d.store.transaction(() => {
      if (answer.usage !== undefined) d.store.appendEvent({ taskId: task.id, runId, type: "run.cost", payload: { usd: usageUsd(answer.usage) } });
      d.store.finishRun(runId, "bad-answer");
    });
    throw e;
  }
  d.store.transaction(() => {
    d.store.appendEvent({ taskId: task.id, runId, type: T_ANSWER, payload: { key: readinessAnswerKey(hash, d.modelName), answer: canonical } });
    if (answer.usage !== undefined) d.store.appendEvent({ taskId: task.id, runId, type: "run.cost", payload: { usd: usageUsd(answer.usage) } });
    d.store.finishRun(runId, "answered");
  });
  return canonical;
}

function commitDecision(d: IntakePassDeps, task: Task, event: "readiness-ok" | "readiness-fail", before: () => void): void {
  d.store.transaction(() => {
    const cur = d.store.getTask(task.id);
    if (cur === undefined || cur.status !== "INTAKE") throw new StoreError("STALE_TRANSITION", `task ${task.id} is no longer in INTAKE`, { taskId: task.id });
    const view = taskView(cur);
    const decision = decide(view, { name: event }, { ...baseContext(stateLimits(d.limits), (t) => redactText(t, d.secrets)) });
    if (decision.kind === "refused") throw new Error(`the state machine refused ${event}: ${decision.code}`);
    before();
    applyTransition(d.store, task.id, view, decision);
  });
}

async function apply(d: IntakePassDeps, task: Task, ref: string, result: IntakeResult, events: ReturnType<Store["listEvents"]>, signal: AbortSignal): Promise<"queued" | "needs-clarification"> {
  const alive = (): void => { if (signal.aborted) throw new LockLost(); };
  alive();
  if (result.readiness === "ready") {
    if (everClaimed(events)) throw new Error("a claimed task is not in intake");
    const yaml = stringify(result.task);
    // The file and the transition share one transaction: a crash after the file leaves the row in INTAKE, and the next pass writes the same text.
    commitDecision(d, task, "readiness-ok", () => { alive(); writeTaskYamlBeforeClaim(d.home, d.project, yaml, { taskId: task.id, state: "INTAKE", everClaimed: false }); });
    return "queued";
  }
  const marker = result.comment.split("\n", 1)[0]!;
  await d.tracker.commentOnce(ref, marker, result.comment);
  alive();
  await d.tracker.transition(ref, "needs-clarification");
  alive();
  commitDecision(d, task, "readiness-fail", alive);
  return "needs-clarification";
}

function recordFailure(d: IntakePassDeps, task: Task, kind: FailureKind, hash: string | null, events: ReturnType<Store["listEvents"]>, box?: Box): TaskOutcome {
  const count = failuresSince(events).count + 1;
  const cause = box?.error === undefined ? undefined : `${box.error.kind}${box.error.status === undefined ? "" : ` ${box.error.status}`}`;
  const paid = box?.paid === true;
  try {
    d.store.appendEvent({ taskId: task.id, type: T_FAILED, payload: { kind, hash, paid, ...(cause === undefined ? {} : { cause }) } });
    if (paid && hash !== null && paidFailures(events, hash).count + 1 === MAX_PAID_FAILURES) {
      d.store.appendEvent({ taskId: task.id, type: T_PARKED, payload: { hash, cause: cause ?? kind } });
      d.signal({ kind: "intake-parked", taskId: task.id, detail: `${MAX_PAID_FAILURES} paid readiness calls failed for this text (${cause ?? kind}); no more calls until the ticket is edited, or for a day` });
    }
  } catch {
    // The store itself failed: the report still says so.
  }
  if (count === FAILURES_BEFORE_SIGNAL) {
    d.signal({ kind: "intake-failing", taskId: task.id, detail: `the readiness check failed ${count} times (${kind}); it is retried with a growing pause. Editing the ticket starts it again at once.` });
  }
  return { taskId: task.id, outcome: "failed", kind, count, ...(cause === undefined ? {} : { cause }) };
}

async function processLocked(d: IntakePassDeps, task: Task, calls: { left: number }, report: IntakePassReport, signal: AbortSignal): Promise<TaskOutcome> {
  const skip = (reason: string): TaskOutcome => ({ taskId: task.id, outcome: "skipped", reason });
  const fresh = d.store.getTask(task.id);
  if (fresh === undefined || fresh.status !== "INTAKE") return skip("not-in-intake");
  const events = d.store.listEvents(task.id);
  if (events.length > MAX_DRIVER_EVENTS) return skip("too-many-events");
  const failed = failuresSince(events);
  if (failed.lastAt !== undefined && d.clock().getTime() < Date.parse(failed.lastAt) + backoffMs(failed.count)) return skip("backoff");
  for (const r of d.store.listRuns(task.id)) if (r.role === RUN_ROLE && r.endedAt === null) d.store.finishRun(r.id, "orphaned");
  const ref = /#([^@#]+)(?:@v\d+)?$/.exec(task.id)?.[1];
  if (ref === undefined) return recordFailure(d, task, "task-id", null, events);
  let snap;
  try {
    snap = await readTicketSnapshot(d.tracker, ref);
  } catch {
    return recordFailure(d, task, "tracker", lastSeen(events)?.hash ?? null, events);
  }
  if (!snap.settled) return skip("unsettled");
  if (!snap.ticket.open) return skip("closed");
  if (taskIdOf(d.project, snap.ticket.ref, fresh.version) !== task.id) return recordFailure(d, task, "task-id", null, events);
  const parsed = parseTicket(snap.ticket);
  const hash = contentHash(parsed);
  const gate = gateFingerprint(snap.ticket, d.policy, snap.editTrusted);
  const seen = lastSeen(events);
  if (seen?.hash !== hash || seen.gate !== gate) d.store.appendEvent({ taskId: task.id, type: T_SEEN, payload: { hash, gate } });
  const box: Box = { paid: false, replayed: false };
  let result: IntakeResult;
  try {
    result = await intakeTicket({
      ticket: snap.ticket, projectId: d.project, version: fresh.version, policy: d.policy,
      trust: snap.editTrusted ? { trusted: true, basis: "written-by-writer" } : { trusted: false, reason: "not-written-by-writer" },
      verifiedText: snap.textFingerprint, llm: guardedLlm(d, fresh, hash, events, box, calls, signal), now: d.clock, secrets: d.secrets,
    });
  } catch (e) {
    if (signal.aborted || e instanceof LockLost) return skip("lock-lost");
    if (box.wait !== undefined) return { taskId: task.id, outcome: "waiting", reason: box.wait.reason };
    if (e instanceof IntakeError && e.code === "READINESS_LLM_FAILED") return recordFailure(d, task, box.error?.kind === "bad-answer" ? "bad-answer" : "model", hash, events, box);
    return recordFailure(d, task, "unexpected", hash, events);
  }
  if (box.replayed) report.replayed += 1;
  try {
    return { taskId: task.id, outcome: await apply(d, task, ref, result, events, signal), paid: box.paid };
  } catch (e) {
    if (signal.aborted || e instanceof LockLost) return skip("lock-lost");
    if (e instanceof StoreError && e.code === "STALE_TRANSITION") return skip("stale");
    return recordFailure(d, task, e instanceof StoreError ? "store" : "tracker", hash, events);
  }
}

async function processTask(d: IntakePassDeps, task: Task, calls: { left: number }, report: IntakePassReport): Promise<TaskOutcome> {
  try {
    return await d.store.withTaskLock(task.id, (_lock, signal) => processLocked(d, task, calls, report, signal));
  } catch (e) {
    if (e instanceof StoreError && e.code === "LOCK_HELD") return { taskId: task.id, outcome: "skipped", reason: "busy" };
    if (e instanceof StoreError && e.code === "LOCK_LOST") return { taskId: task.id, outcome: "skipped", reason: "lock-lost" };
    return { taskId: task.id, outcome: "failed", kind: "unexpected", count: 0 };
  }
}

/** Rows of this project in INTAKE, the ones tried least recently first, so a ticket that keeps failing cannot starve the others. */
function candidates(d: IntakePassDeps): { tasks: Task[]; truncated: boolean } {
  const all = listTasks(d.store).filter((t) => t.project === d.project && t.status === "INTAKE");
  const tasks = all.slice(0, MAX_CANDIDATES).map((t) => ({ t, last: failuresSince(d.store.listEvents(t.id)).lastAt ?? "" }));
  tasks.sort((a, b) => (a.last < b.last ? -1 : a.last > b.last ? 1 : 0));
  return { tasks: tasks.map((x) => x.t), truncated: all.length > MAX_CANDIDATES };
}

async function adopt(d: IntakePassDeps, limit: number, report: IntakePassReport): Promise<void> {
  let listed;
  try {
    listed = await d.tracker.listReady();
  } catch (e) {
    report.listError = errName(e);
    return;
  }
  if (listed.truncated) report.truncated = true;
  for (const t of listed.tickets) {
    if (!t.open) continue;
    const id = taskIdOf(d.project, t.ref, 1);
    if (d.store.getTask(id) !== undefined) continue;
    if (report.adopted.length >= limit) { report.truncated = true; break; }
    try {
      d.store.createTask({ id, project: d.project, maxRuns: d.limits.max_runs });
      report.adopted.push(id);
    } catch (e) {
      // Another process made the row first: it is theirs. Anything else is reported by the next pass reading the row.
      if (!(e instanceof StoreError && e.code === "TASK_EXISTS")) report.listError = errName(e);
    }
  }
}

/**
 * One intake pass (spec 3, 4.1 and 4.2 rows "readiness ok/fail"): the tickets that wait at the tracker get a row in INTAKE
 * (the row is the claim: one ticket, one task, also with two processes), and every row in INTAKE is judged under its task
 * lock: snapshot and trust, the readiness gate, one model call at most, and the result is stored. A crash at any point leaves
 * a row in INTAKE that the next pass finishes; a paid answer is kept, so it is not paid for twice.
 *
 * Border with the reconciler (reconciler/ticket-duty.ts): it owns tasks that already have a state past INTAKE. A ticket edit
 * or close there moves NEEDS_CLARIFICATION/QUEUED back to INTAKE (same version) or cancels; from there this driver judges again.
 * It returns data and throws nothing for one bad ticket.
 */
export async function intakePass(d: IntakePassDeps): Promise<IntakePassReport> {
  const max = d.maxTickets ?? DEFAULT_MAX_TICKETS;
  const report: IntakePassReport = { truncated: false, adopted: [], results: [], paidCalls: 0, replayed: 0 };
  const calls = { left: d.maxPaidCalls ?? DEFAULT_MAX_PAID_CALLS };
  await adopt(d, max, report);
  const { tasks, truncated } = candidates(d);
  if (truncated || tasks.length > max) report.truncated = true;
  for (const task of tasks.slice(0, max)) {
    const before = calls.left;
    const outcome = await processTask(d, task, calls, report);
    report.paidCalls += before - calls.left;
    report.results.push(outcome);
  }
  return report;
}

export { T_ANSWER, T_FAILED };
