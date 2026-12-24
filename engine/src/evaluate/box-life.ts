import type { Slot } from "../workspace/index.ts";
import { removeBoxFiles, removeEvalBox } from "./container.ts";
import type { EvalBox } from "./container.ts";
import { EvaluateFailure } from "./errors.ts";

/** What tests may replace in the life of the box: how long a docker removal may take, and how the host files go. */
export type BoxLifeHooks = { dockerCallMs?: number; removeBoxFiles?: (box: EvalBox) => Promise<void> };

/** Before anything is started: an eval box of an earlier run (an engine that died) holds a key and sits on this network. It goes first, or nothing starts. */
export async function sweepEarlierBox(slot: Slot, h: BoxLifeHooks = {}): Promise<void> {
  if (!(await removeEvalBox(slot, h.dockerCallMs))) throw new EvaluateFailure("docker_failed", "an eval container of an earlier run could not be removed", undefined, true);
}

/**
 * Whatever the run did, in this order: the eval container with the key (and its volume) first, then the host files of the box,
 * then whatever else the caller started (the app). Each step runs even when an earlier one failed. Returns true when something
 * could not be removed: the caller reports it as `cleanupFailed`.
 */
export async function teardownBox(slot: Slot, box: EvalBox | undefined, h: BoxLifeHooks = {}, stopApp?: () => Promise<boolean>): Promise<boolean> {
  const boxGone = await removeEvalBox(slot, h.dockerCallMs);
  const filesGone = box === undefined ? true : await (h.removeBoxFiles ?? removeBoxFiles)(box).then(() => true, () => false);
  const appGone = stopApp === undefined ? true : await stopApp().catch(() => false);
  return !(boxGone && filesGone && appGone);
}
