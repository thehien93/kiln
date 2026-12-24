import type { FailureClass, ParsedEvent } from "./events.ts";
import { inWindow } from "./window.ts";
import type { Window } from "./window.ts";

export type Block = { taskId: string; reason: string; failureClass: FailureClass | undefined; at: Date };

/**
 * An event that puts a task into BLOCKED: `task.blocked` (written by the week 1 loop) or a `task.transition` into
 * BLOCKED. A transition from BLOCKED to BLOCKED (a person pushed while blocked: only the reason changes) is not a new block.
 */
export function asBlock(e: ParsedEvent): Block | undefined {
  if (e.type === "task.blocked") return { taskId: e.taskId, reason: e.reason, failureClass: e.failureClass, at: e.at };
  if (e.type === "task.transition" && e.to === "BLOCKED" && e.from !== "BLOCKED") return { taskId: e.taskId, reason: e.reason ?? "unknown", failureClass: e.failureClass, at: e.at };
  return undefined;
}

/** One entry per task blocked in the window: its last block. A task that both writers describe counts once. */
export function blocksIn(events: readonly ParsedEvent[], w: Window): Block[] {
  const last = new Map<string, Block>();
  for (const e of events) {
    const b = asBlock(e);
    if (b !== undefined && inWindow(b.at, w)) last.set(b.taskId, b);
  }
  return [...last.values()];
}
