import { effectiveMerges, revertedShas } from "../scheduler/index.ts";
import type { DepEvent } from "../scheduler/index.ts";
import { syncPr } from "../pr/index.ts";
import { taskBranch } from "../git/index.ts";
import type { SyncDecision } from "../pr/index.ts";
import type { Task } from "../store/index.ts";
import { appendMergeByPerson } from "../store/index.ts";
import { T_MERGED } from "./events.ts";
import { noteOnce } from "./ticket-duty.ts";
import { baseOf } from "./facts.ts";
import type { AskBudget } from "./review-access.ts";
import type { TaskFacts } from "./facts.ts";
import { emit, step } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

const versionOf = (id: string): number => Number(/@v(\d+)$/.exec(id)?.[1] ?? 1);

export type PrPhase =
  /** A read failed: no destructive step may rely on the PR this tick. */
  | { kind: "unknown" }
  | { kind: "ok"; prMerged: boolean; changed: boolean };

export interface TickShared {
  /** `task.merged` and `task.reverted` events of every task, read once per tick. */
  mergeEvents: readonly DepEvent[];
  /** `pr.opened` events of every task: a revert PR names a PR number. */
  prEvents: readonly DepEvent[];
  tasks: readonly Task[];
  /** How many permission requests the review duty may still send in this tick, over all PRs (a stranger cannot use up the request budget). */
  askBudget: AskBudget;
}

/** Merge SHAs of older versions of the same task that are in effect on base (spec 3, `built_on`). */
export function builtOnOf(task: Task, shared: TickShared): string[] {
  const reverted = revertedShas(shared.mergeEvents);
  const older = shared.mergeEvents.filter((e) => e.type !== T_MERGED || versionOf(e.taskId) < versionOf(task.id));
  return effectiveMerges(baseOf(task.id), older, reverted).filter((sha) => !shared.mergeEvents.some((e) => e.type === T_MERGED && e.taskId === task.id && (e.payload as { mergeSha?: string }).mergeSha === sha));
}

function foreignDetail(d: ReconcilerDeps, task: Task, ref: string, head: string): "own" | "foreign" {
  const push = d.store.getPushState(d.project, ref);
  if (push.pendingPushSha !== head) return "foreign";
  // The push landed and the engine died before it recorded that: it is ours. Under the task lock no push is in flight.
  d.store.reconcilePush(d.project, ref, head);
  return "own";
}

type MergePayload = Extract<SyncDecision, { kind: "merged" }>["event"]["payload"];
type RecordedMerge = MergePayload & { acVerifiedPatchId?: string; acMismatch?: true };

/**
 * Spec 4.6: after an engine merge the patch-id of the merge commit is compared with the one the accepted evaluation
 * covered. Equal: the record carries `acVerifiedPatchId` and the merge satisfies `depends_on`. Different, or unknown (no
 * verified id, a failed or empty read): the record carries `acMismatch` and no id, so `depends_on` stays unmet, and a person
 * is told once (comment and signal, see `tellMismatch`). A person's merge needs no id.
 */
async function withPatchId(d: ReconcilerDeps, task: Task, p: MergePayload, report: TickReport): Promise<RecordedMerge> {
  if (p.by !== "engine") return p;
  const expected = d.patchIds.verified(task);
  let got: string | null = null;
  try {
    got = await d.patchIds.ofMerge(p.mergeSha);
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "pr", code: "unknown-evidence", detail: `patch-id of the merge not readable: ${e instanceof Error ? e.name : "error"}` });
  }
  return expected !== undefined && got !== null && got === expected ? { ...p, acVerifiedPatchId: got } : { ...p, acMismatch: true };
}

const MISMATCH = "The merge commit of this task does not carry the change that was verified (or Kiln could not check it). Kiln does not count this merge for the tasks that depend on it until a person confirms it with `kiln accept`.";

async function applyDecision(d: ReconcilerDeps, task: Task, facts: TaskFacts, decision: SyncDecision, report: TickReport): Promise<boolean> {
  const sf = { limits: d.limits, redact: d.redact, facts };
  const record = (r: ReturnType<typeof step>, event: string): boolean => {
    if (r.kind === "applied") report.applied.push({ taskId: task.id, event, to: r.task.status });
    else emit(d, report, { taskId: task.id, phase: "pr", code: r.kind === "stale" ? "stale" : r.code, detail: event });
    return r.kind === "applied";
  };
  if (decision.kind === "merged") {
    const p = await withPatchId(d, task, decision.event.payload, report);
    const merger = decision.pr.mergedBy ?? undefined;
    if (!facts.merged.some((m) => m.mergeSha === p.mergeSha)) {
      // A person's merge counts as an intervention; the transition that follows writes it, except for a cancelled task, which has none.
      if (p.by === "human" && decision.to === "CANCELLED") appendMergeByPerson(d.store, task.id, p, merger);
      else d.store.appendEvent({ taskId: task.id, type: decision.event.type, payload: p });
    }
    if (p.acMismatch === true) await noteOnce(d, task, facts, `ac-mismatch:${p.mergeSha}`, MISMATCH, { kind: "ac-mismatch", taskId: task.id, sha: p.mergeSha });
    if (decision.to === "CANCELLED") return true;
    return record(step(d.store, task, "merged-externally", { ...sf, hasOpenPr: true, ...(merger === undefined ? {} : { actor: merger }) }), "merged-externally");
  }
  if (decision.kind === "closed") return record(step(d.store, task, decision.transition.event, { ...sf, hasOpenPr: true, closedByEngine: false }), decision.transition.event);
  if (decision.kind === "foreign-push") {
    const ref = `refs/heads/${taskBranch(task.id)}`;
    if (decision.pr === undefined && facts.prNumbers.length > 0) {
      emit(d, report, { taskId: task.id, phase: "pr", code: "unknown-evidence", detail: "no PR listed for a task with a known PR" });
      return false;
    }
    if (foreignDetail(d, task, ref, decision.foreignPush.headSha) === "own") return false;
    return record(step(d.store, task, decision.transition.event, { ...sf, hasOpenPr: decision.pr !== undefined }, decision.foreignPush.headSha), decision.transition.event);
  }
  return false;
}

/**
 * Compares the PR of the task branch with the store (spec 4.2): merged by hand, closed by a person, pushed by hand.
 * Runs under the task lock. An error is "unknown": it is reported and nothing is changed.
 */
export async function prPhase(d: ReconcilerDeps, task: Task, facts: TaskFacts, shared: TickShared, report: TickReport): Promise<PrPhase> {
  if (!facts.everClaimed && facts.prNumbers.length === 0) return { kind: "ok", prMerged: false, changed: false };
  const branch = taskBranch(task.id);
  const push = d.store.getPushState(d.project, `refs/heads/${branch}`);
  const superseded = task.status === "CANCELLED" && shared.tasks.some((t) => baseOf(t.id) === baseOf(task.id) && t.version > task.version);
  let decision: SyncDecision;
  try {
    decision = await syncPr({
      client: d.prs,
      task: {
        state: task.status, branch, lastPushedSha: push.lastPushedSha ?? undefined, verifiedSha: undefined, superseded,
        engineClosed: facts.engineClosedPr, builtOn: builtOnOf(task, shared), reportedForeignSha: facts.reportedForeignSha,
      },
    });
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "pr", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return { kind: "unknown" };
  }
  if (decision.kind === "none" && decision.pr === undefined && facts.prNumbers.length > 0) {
    // The store knows a PR and GitHub lists none: a lag, a lost token or a deleted fork. Not evidence of anything.
    emit(d, report, { taskId: task.id, phase: "pr", code: "unknown-evidence", detail: "no PR listed for a task with a known PR" });
    return { kind: "unknown" };
  }
  const changed = await applyDecision(d, task, facts, decision, report);
  return { kind: "ok", prMerged: decision.kind === "merged", changed };
}
