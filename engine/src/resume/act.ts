import { HEAD_ADOPTED_EVENT, applyTransition, baseContext, decide, lastBlock, taskView } from "../state/index.ts";
import type { Decision, Limits, Stage, State, Transition } from "../state/index.ts";
import { BUDGET_REFILL_EVENT } from "../store/index.ts";
import type { Store, Task, TaskLock } from "../store/index.ts";
import { ANSWERS_EVENT } from "./answers.ts";
import type { AnswerBatch } from "./answers.ts";

// The acts of a person on a BLOCKED task (spec 4.2, rows "BLOCKED resume" and "BLOCKED abandon"). The table decides; this file puts
// the effects of the row into ONE transaction with the transition, under the proof of the task lock (lesson V).

export type RefusalCode = "unknown-task" | "not-blocked" | "lease-live" | "head-needed" | "head-unexpected" | "head-refused" | "comments-unreadable" | "dossier-too-large" | "table";
export type Refused = { kind: "refused"; code: RefusalCode; message: string };

/** The head a person's act takes in: the branch of the task at the full SHA the person was shown, or `null` when the branch is gone. */
export type Adoption = { project: string; ref: string; sha: string | null };

export type Resumed = { kind: "resumed"; rowId: string; to: State; stage: Stage | null; resumeStage: string | null; maxRuns: number; adopted: boolean; answers: number };
export type Abandoned = { kind: "abandoned"; rowId: string; to: State };

/** The part of a task row that the acts read before anything is written. */
export type Blocked = { task: Task; reason: string | null; from: State | null };

const refuse = (code: RefusalCode, message: string): Refused => ({ kind: "refused", code, message });

/** Why the task cannot be acted on, or what it is blocked for. Read inside the transaction of the act, and before the network work as a hint only. */
export function inspectBlocked(store: Pick<Store, "getTask" | "listEvents">, taskId: string, nowIso: string): Blocked | Refused {
  const task = store.getTask(taskId);
  if (task === undefined) return refuse("unknown-task", `there is no task ${JSON.stringify(taskId.slice(0, 80))} in this home`);
  if (task.status !== "BLOCKED") return refuse("not-blocked", `the task is ${task.status}, not BLOCKED: nothing was changed`);
  if (task.leaseOwner !== null && task.leaseUntil !== null && task.leaseUntil >= nowIso) return refuse("lease-live", "a worker still holds the lease of the task: it is not done with the block yet; try again in a moment");
  const b = lastBlock(store.listEvents(taskId));
  return { task, reason: b.blockedReason, from: b.blockedFrom };
}

function decideFor(event: "resume" | "abandon", b: Blocked, limits: Limits, redact: (t: string) => string): Decision {
  return decide(taskView(b.task), { name: event }, { ...baseContext(limits, redact), blockedFrom: b.from, blockedReason: b.reason });
}

/** What `kiln resume` must do for this block, without writing: the decision of the table (a person's head is needed exactly when the row adopts it). */
export function planResume(store: Pick<Store, "getTask" | "listEvents">, taskId: string, nowIso: string, limits: Limits, redact: (t: string) => string): { b: Blocked; t: Transition } | Refused {
  const b = inspectBlocked(store, taskId, nowIso);
  if ("kind" in b) return b;
  const d = decideFor("resume", b, limits, redact);
  return d.kind === "refused" ? refuse("table", d.message) : { b, t: d };
}

export const adoptsHead = (t: Transition): boolean => t.actions.includes("adopt-foreign-head");

export type ResumeInput = {
  store: Store;
  taskId: string;
  /** The proof that this process holds the task lock: renewed inside the transaction, so a lost lock stops the write. */
  lock: TaskLock;
  limits: Limits;
  redact: (text: string) => string;
  /** Who did it (for `human.intervention`, written by the transition itself); unknown when the caller cannot say. */
  by?: string;
  adoption?: Adoption | undefined;
  answers?: AnswerBatch | undefined;
};

/**
 * One transaction: the lock is renewed, the task is read again and checked (a decision made before is only a hint, lesson U), the table
 * decides, and then the transition, the refill of the budget, the head and the answers are written together. A kill leaves all of it or
 * none of it. Nothing here touches the network, git or the dossier: what they gave is passed in.
 */
export function resumeTask(i: ResumeInput): Resumed | Refused {
  return i.store.transaction((_db, now) => {
    i.store.renewTaskLock(i.lock);
    const planned = planResume(i.store, i.taskId, now, i.limits, i.redact);
    if ("kind" in planned) return planned;
    const { b, t } = planned;
    const adopts = adoptsHead(t);
    if (adopts && i.adoption === undefined) return refuse("head-needed", "the task is blocked because its branch was moved by someone else: the head must be fetched and checked first");
    if (!adopts && i.adoption !== undefined) return refuse("head-unexpected", "this block is not about the branch: no head is taken in");
    applyTransition(i.store, i.taskId, taskView(b.task), t, i.by);
    const events = i.store.listEvents(i.taskId);
    if (t.actions.includes("refill-budget")) {
      const afterRunId = i.store.listRuns(i.taskId).reduce((m, r) => Math.max(m, r.id), 0);
      i.store.appendEvent({ taskId: i.taskId, type: BUDGET_REFILL_EVENT, payload: { afterRunId } });
    }
    if (i.adoption !== undefined) {
      i.store.adoptRemote(i.adoption.project, i.adoption.ref, i.adoption.sha);
      i.store.appendEvent({ taskId: i.taskId, type: HEAD_ADOPTED_EVENT, payload: { sha: i.adoption.sha } });
    }
    const answers = i.answers?.items.length ?? 0;
    if (i.answers !== undefined && (answers > 0 || i.answers.note !== undefined)) i.store.appendEvent({ taskId: i.taskId, type: ANSWERS_EVENT, payload: i.answers });
    void events;
    return { kind: "resumed", rowId: t.rowId, to: t.to, stage: t.stage, resumeStage: t.resumeStage, maxRuns: t.maxRuns, adopted: i.adoption !== undefined, answers };
  });
}

export type AbandonInput = Pick<ResumeInput, "store" | "taskId" | "lock" | "limits" | "redact" | "by">;

/** `kiln abandon`: the transition CANCELLED and nothing else. The PR is closed with the reason, and the slot is released, by the duties that exist (`closePrDuty`, the slots duty): they look at the state, so a kill here loses nothing. */
export function abandonTask(i: AbandonInput): Abandoned | Refused {
  return i.store.transaction((_db, now) => {
    i.store.renewTaskLock(i.lock);
    const b = inspectBlocked(i.store, i.taskId, now);
    if ("kind" in b) return b;
    const d = decideFor("abandon", b, i.limits, i.redact);
    if (d.kind === "refused") return refuse("table", d.message);
    applyTransition(i.store, i.taskId, taskView(b.task), d, i.by);
    return { kind: "abandoned", rowId: d.rowId, to: d.to };
  });
}
