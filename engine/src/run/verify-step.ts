import { refTip, verifiedBySha } from "./facts.ts";
import { cleanPlain, say } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { ensurePushed, headPushed } from "./pushed.ts";
import { adoptedHead } from "../state/index.ts";
import { classifyFor, recordEnd, writeEvent } from "./state.ts";
import { countInfra, isComplete, noteBlocked, progressAt, verifyCommit } from "./steps.ts";
import { move } from "./transition.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

export const FIX_OWED_EVENT = "task.fix_owed";

/** True when the head has a verify or evaluate failure that no later commit answered: the loop must spawn a fix run, not move on. */
export function fixOwed(d: RunDeps, head: string): boolean {
  const last = d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === FIX_OWED_EVENT).at(-1);
  return last !== undefined && (last.payload as { sha: string }).sha === head;
}

export const noteFixOwed = (d: RunDeps, head: string, why: CleanText): void =>
  void writeEvent(d, { taskId: d.cfg.task.task_id, type: FIX_OWED_EVENT, payload: { sha: head, why: cleanPlain(why, 300) } });

/**
 * VERIFYING (spec 4.2): the head is pushed first (a push failure costs no evaluator run), then graded. An infrastructure
 * failure of the grader is `infra-error` (same state, infra+1, bounded by the ceiling, also when the head causes it every
 * time) and never a fail. A fail, or a pass with plan steps not done, goes back to implement and counts one attempt.
 */
export async function verifyStep(d: RunDeps): Promise<TaskEnd | undefined> {
  const head = (await refTip(d.git.engineGit, d.cfg.ref)) ?? d.cfg.baseSha;
  const stop = await ensurePushed(d, head);
  if (stop !== undefined) return stop;
  if (!headPushed(d, head)) return undefined;
  let v = verifiedBySha(d.store, d.cfg.task.task_id, d.cfg.baseSha).get(head);
  if (v === undefined) {
    try {
      const end = await verifyCommit(d, head, `verify-${head.slice(0, 12)}`);
      if (end !== undefined) return recordEnd(d, end);
    } catch (e) {
      const f = classifyFor(d, e);
      if (f.kind === "bug") throw e;
      if (f.kind === "policy" || f.kind === "config") return recordEnd(d, { status: "blocked", reason: f.kind, detail: f.message });
      await countInfra(d, f.message);
      return undefined;
    }
    v = verifiedBySha(d.store, d.cfg.task.task_id, d.cfg.baseSha).get(head);
  }
  const prog = await progressAt(d, head);
  // A head a person took in (`kiln resume`, spec 4.2 line 320) goes to the evaluator when verify passed: it has no checkpoint trailers, so the plan steps cannot be read from it; the evaluator judges it against the contract.
  const theirs = adoptedHead(d.store.listEvents(d.cfg.task.task_id)) === head;
  if (v?.passed === true && (theirs || isComplete(prog, head))) return noteBlocked(d, move(d, "verify-pass"));
  if (v?.timedOut === true) {
    noteFixOwed(d, head, say`verify timed out`);
    return noteBlocked(d, move(d, "verify-timeout", {}, say`timeout: verify ran past the stage timeout and was killed`));
  }
  const why = v?.passed === true ? say`verify passed but plan steps are not all done` : say`verify failed: ${cleanPlain(v?.reason ?? "no result", 300)}`;
  noteFixOwed(d, head, why);
  return noteBlocked(d, move(d, "verify-fail", {}, why));
}
