import { T_REVERTED } from "./events.ts";
import { noted } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import { revertedShas } from "../scheduler/index.ts";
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

/**
 * Reads the base branch for reverts of a recorded merge SHA and writes `task.reverted { sha }` on the task that owns
 * it, once per SHA. The cursor moves only when the read was complete and every write worked. Not seen: a revert older
 * than the cursor of the source, a revert of a revert, and a revert whose message names neither a SHA nor this repo's PR.
 */
export async function revertScan(d: ReconcilerDeps, shared: TickShared, report: TickReport): Promise<boolean> {
  let read: Awaited<ReturnType<ReconcilerDeps["base"]["read"]>>;
  try {
    read = await d.base.read();
  } catch (e) {
    emit(d, report, { taskId: null, phase: "revert", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return false;
  }
  const owner = mergeShasByTask(shared);
  const already = revertedShas(shared.mergeEvents);
  const byPr = new Map<number, string>();
  for (const e of shared.prEvents) {
    const n = payloadOf(e)["number"];
    if (e.type === "pr.opened" && typeof n === "number") byPr.set(n, e.taskId);
  }
  let wrote = false;
  for (const c of read.commits) {
    const t = revertTargets(c.message, d.prs.repo);
    const fromPr = t.prs.flatMap((n) => [...owner].filter(([, task]) => task === byPr.get(n)).map(([sha]) => sha));
    for (const sha of new Set([...t.shas, ...fromPr])) {
      const taskId = owner.get(sha);
      if (taskId === undefined || already.has(sha)) continue;
      d.store.appendEvent({ taskId, type: T_REVERTED, payload: { sha } });
      already.add(sha);
      wrote = true;
    }
  }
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
