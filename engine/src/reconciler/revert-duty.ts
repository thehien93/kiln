import { T_REVERTED } from "./events.ts";
import { noted } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import { revertedShas } from "../scheduler/index.ts";
import { MAX_PENDING_REVERTS, addPendingRevert, listPendingReverts, markPendingReported, prunePendingReverts, removePendingRevert } from "../store/index.ts";
import type { Task } from "../store/index.ts";
import type { TickShared } from "./pr-duty.ts";
import { emit, step } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";
import { T_NOTED } from "./events.ts";

const SHA_REVERT = /This reverts commit ([0-9a-f]{40})\b/g;
const PR_REVERT = /^Reverts ([A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})[ \t]*$/gm;

/** SHAs and PR numbers that a base commit says it reverts (spec 8.1: `This reverts commit <sha>` and GitHub's `Reverts owner/repo#N`). */
export function revertTargets(message: string, repo: string): { shas: string[]; prs: number[] } {
  const shas = [...message.matchAll(SHA_REVERT)].map((m) => m[1] as string);
  const prs = [...message.matchAll(PR_REVERT)].filter((m) => m[1] === repo).map((m) => Number(m[2]));
  return { shas, prs };
}

const payloadOf = (e: { payload: unknown }): Record<string, unknown> => (e.payload ?? {}) as Record<string, unknown>;

function mergeShasByTask(shared: TickShared): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of shared.mergeEvents) {
    const sha = payloadOf(e)["mergeSha"];
    if (e.type === "task.merged" && typeof sha === "string") out.set(sha, e.taskId);
  }
  return out;
}

const DAY_MS = 86_400_000;

/** The (task, sha) pairs a pending target names right now; none while the merge it names is not recorded. */
function resolve(target: string, owner: ReadonlyMap<string, string>, byPr: ReadonlyMap<number, string>): { taskId: string; sha: string }[] {
  if (target.startsWith("sha:")) {
    const sha = target.slice(4);
    const taskId = owner.get(sha);
    return taskId === undefined ? [] : [{ taskId, sha }];
  }
  const task = byPr.get(Number(target.slice(3)));
  return [...owner].filter(([, t]) => t === task).map(([sha, taskId]) => ({ taskId, sha }));
}

/**
 * Matches the stored pending reverts with the merges recorded so far: a match writes `task.reverted { sha }` on the task
 * that owns the SHA, once per SHA, and then drops the pending row. A row that matches nothing stays; after
 * `pendingRevertReportMs` (a day) a person is told once. Run at the start of a tick and again at its end, so a merge
 * recorded in the middle of a tick finds its revert in the same tick.
 */
export async function matchPendingReverts(d: ReconcilerDeps, shared: TickShared, report: TickReport): Promise<boolean> {
  const owner = mergeShasByTask(shared);
  const already = revertedShas(shared.mergeEvents);
  const byPr = new Map<number, string>();
  for (const e of shared.prEvents) {
    const n = payloadOf(e)["number"];
    if (e.type === "pr.opened" && typeof n === "number") byPr.set(n, e.taskId);
  }
  prunePendingReverts(d.store, d.project, new Date(d.clock().getTime() - (d.pendingRevertKeepMs ?? 30 * DAY_MS)).toISOString());
  let wrote = false;
  for (const p of listPendingReverts(d.store, d.project)) {
    const pairs = resolve(p.target, owner, byPr);
    if (pairs.length === 0) {
      const wait = d.pendingRevertReportMs ?? DAY_MS;
      if (p.reportedAt === null && d.clock().getTime() - Date.parse(p.seenAt) >= wait) {
        emit(d, report, { taskId: null, phase: "revert", code: "unmatched-revert", detail: "a revert names a merge the store never recorded" });
        await d.signal({ kind: "revert-unmatched", target: p.target });
        markPendingReported(d.store, d.project, p.target);
      }
      continue;
    }
    for (const { taskId, sha } of pairs) {
      if (already.has(sha)) continue;
      d.store.appendEvent({ taskId, type: T_REVERTED, payload: { sha } });
      already.add(sha);
      wrote = true;
    }
    removePendingRevert(d.store, d.project, p.target);
  }
  return wrote;
}

/**
 * Reads the base branch for reverts (spec 8.1). Every target it names is stored as pending FIRST, then matched, and only
 * then does the source's cursor move: a crash in between rescans the window and the insert is a no-op, so a revert of a
 * merge that is not recorded yet (a person merged and reverted inside one window) is kept, never skipped. The cursor
 * moves only when the read was complete. Not seen: a revert of a revert, and a message naming neither a SHA nor this repo's PR.
 * Believed: a commit message that claims a revert, also when a person wrote it; the wrong answer is the safe side
 * (dependents wait and a person is told).
 */
export async function revertScan(d: ReconcilerDeps, shared: TickShared, report: TickReport): Promise<boolean> {
  let read: Awaited<ReturnType<ReconcilerDeps["base"]["read"]>>;
  try {
    read = await d.base.read();
  } catch (e) {
    emit(d, report, { taskId: null, phase: "revert", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return false;
  }
  let full = false;
  for (const c of read.commits) {
    const t = revertTargets(c.message, d.prs.repo);
    for (const target of [...new Set(t.shas.map((s) => `sha:${s}`)), ...new Set(t.prs.map((n) => `pr:${n}`))]) {
      if (addPendingRevert(d.store, d.project, target) === "full") full = true;
    }
  }
  if (full) {
    emit(d, report, { taskId: null, phase: "revert", code: "pending-full", detail: `the pending reverts reached ${MAX_PENDING_REVERTS}; the cursor stays so nothing is lost` });
    await d.signal({ kind: "revert-unmatched", target: "limit" });
  }
  const wrote = await matchPendingReverts(d, shared, report);
  if (full) return wrote;
  if (!read.complete) emit(d, report, { taskId: null, phase: "revert", code: "truncated", detail: "the base history was not read to the cursor; the cursor stays" });
  else await read.advance();
  return wrote;
}

/** A task whose own merge SHA, or one in its `built_on`, was reverted becomes REVERTED (spec 4.2); a signal goes out once per SHA. */
export async function revertPhase(d: ReconcilerDeps, task: Task, facts: TaskFacts, shared: TickShared, report: TickReport): Promise<boolean> {
  if (!["MERGED", "LEARNING", "DONE", "REVERTED"].includes(task.status)) return false;
  const reverted = revertedShas(shared.mergeEvents);
  const hit = facts.merged.flatMap((m) => [m.mergeSha, ...m.builtOn]).filter((sha) => reverted.has(sha));
  if (hit.length === 0) return false;
  let changed = false;
  let current = task;
  if (task.status !== "REVERTED") {
    const r = step(d.store, task, "revert-detected", { limits: d.limits, redact: d.redact, facts }, hit[0]);
    if (r.kind !== "applied") {
      emit(d, report, { taskId: task.id, phase: "revert", code: r.kind === "stale" ? "stale" : r.code, detail: "revert-detected" });
      return false;
    }
    report.applied.push({ taskId: task.id, event: "revert-detected", to: r.task.status });
    current = r.task;
    changed = true;
    await d.control.stop(task.id);
  }
  const key = `revert:${hit[0]}`;
  if (!noted(facts.events, key)) {
    await d.signal({ kind: "revert", taskId: current.id, sha: hit[0] as string });
    d.store.appendEvent({ taskId: current.id, type: T_NOTED, payload: { key } });
  }
  return changed;
}
