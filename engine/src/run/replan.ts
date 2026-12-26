import { VERSION_EVENT, contractNumber } from "./contract-current.ts";
import { writeEvent } from "./state.ts";
import { fieldOf } from "../state/index.ts";
import { cleanFor } from "./clean.ts";
import type { RunDeps } from "./types.ts";

export const REPLAN_EVENT = "contract.replan";
export { VERSION_EVENT };
const MAX_BLOCKER = 1500;

export type VersionPayload = { version: number; afterRun: number };

const eventsOf = (d: RunDeps, type: string) => d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === type);

/** The `replan` handoff of the agent, kept as an event so the planner can read it and a restart still knows the re-plan is owed. */
export function noteReplan(d: RunDeps, runLabel: string, blocker: string): void {
  const text = cleanFor(d, blocker, MAX_BLOCKER);
  writeEvent(d, { taskId: d.cfg.task.task_id, type: REPLAN_EVENT, payload: { run: runLabel, blocker: text } });
}

/** A re-plan is owed while there are more `replan` requests than contract versions after the first. */
export function replanPending(d: RunDeps): boolean {
  return eventsOf(d, REPLAN_EVENT).length > Math.max(0, contractNumber(d.store, d.dossier, d.cfg.task.task_id) - 1);
}

/** The last request for a re-plan: rejections and objections count from here (0 when there was none). */
export function cycleStart(d: RunDeps): number {
  // A person's resume starts a new cycle too: the objections and rejections that blocked the task must not block it again at once.
  const resumed = d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === "task.transition" && fieldOf(e.payload, "event") === "resume").at(-1)?.seq ?? 0;
  return Math.max(eventsOf(d, REPLAN_EVENT).at(-1)?.seq ?? 0, resumed);
}

export function lastBlocker(d: RunDeps): string | undefined {
  return (eventsOf(d, REPLAN_EVENT).at(-1)?.payload as { blocker?: string } | undefined)?.blocker;
}

/** Written BEFORE the contract file: a crash between the two leaves an event for a version that does not exist yet, which `stepFloor` ignores. */
export function noteVersion(d: RunDeps, version: number, afterRun: number): void {
  writeEvent(d, { taskId: d.cfg.task.task_id, type: VERSION_EVENT, payload: { version, afterRun } satisfies VersionPayload });
}

/**
 * The runs whose checkpoints count for the newest contract. Step ids repeat across versions (`plan#1` again), so a
 * checkpoint made before version N was agreed cannot finish a step of version N: only runs after it count.
 */
export function stepFloor(d: RunDeps): number {
  const current = contractNumber(d.store, d.dossier, d.cfg.task.task_id);
  const last = eventsOf(d, VERSION_EVENT).filter((e) => (e.payload as VersionPayload).version === current).at(-1);
  return last === undefined ? 0 : (last.payload as VersionPayload).afterRun;
}

export function runNumber(label: string): number {
  const m = /^r-(\d+)$/.exec(label);
  return m === null ? 0 : Number(m[1]);
}
