import type { CheckpointRequest } from "../checkpoint/index.ts";
import { say, word } from "./clean.ts";
import { pushProblem } from "./perform.ts";
import { countInfra, pushOptions } from "./steps.ts";
import { classifyFor, recordEnd } from "./state.ts";
import type { RunDeps, TaskEnd } from "./types.ts";

export const headPushed = (d: RunDeps, head: string): boolean => d.store.getPushState(d.cfg.project.id, d.cfg.ref).lastPushedSha === head;

/** Push a head that engine.git holds but the remote does not: the checkpoint's own push failed, or the engine died before it ran. */
async function pushPending(d: RunDeps, head: string): Promise<TaskEnd | undefined> {
  const req: CheckpointRequest = {
    project: d.cfg.project.id, taskId: d.cfg.task.task_id, runId: "r-push", role: "implement", assignedSha: head, ref: d.cfg.ref, handoff: null, push: pushOptions(d),
  };
  const push = await d.workspace.push(req, head);
  const stop = pushProblem(push);
  return stop === undefined ? undefined : { status: "blocked", reason: `push_${push.status}`, detail: stop };
}

/**
 * A head becomes PR_OPEN only when it is on the remote (L12). Checked in VERIFYING, before `verify-pass`, so a push failure
 * never costs an evaluator run. A transient failure is counted in `infra` (bounded); policy and config block at once.
 * Returns an end when the task is blocked; undefined when the head is pushed or a retry is owed (check `headPushed`).
 */
export async function ensurePushed(d: RunDeps, head: string): Promise<TaskEnd | undefined> {
  if (headPushed(d, head)) return undefined;
  try {
    const stop = await pushPending(d, head);
    if (stop !== undefined) return recordEnd(d, stop);
  } catch (e) {
    const f = classifyFor(d, e);
    if (f.kind === "bug") throw e;
    if (f.kind === "policy" || f.kind === "config") return recordEnd(d, { status: "blocked", reason: f.kind, detail: f.message });
    await countInfra(d, f.message);
    return undefined;
  }
  if (headPushed(d, head)) return undefined;
  const pushed = d.store.getPushState(d.cfg.project.id, d.cfg.ref).lastPushedSha;
  return recordEnd(d, { status: "blocked", reason: "head_not_pushed", detail: say`${word(head.slice(0, 8))} passed verify but is not on the remote (last pushed: ${word(pushed?.slice(0, 8) ?? "nothing")}): a person must look` });
}
