import { makeRedactor } from "../adapters/agent/index.ts";
import { clip, sanitize } from "../context/index.ts";
import { contractVersion } from "../dossier/index.ts";
import type { RunDeps } from "./types.ts";

export const REPLAN_EVENT = "contract.replan";
export const VERSION_EVENT = "contract.version";
const MAX_BLOCKER = 1500;

export type VersionPayload = { version: number; afterRun: number };

const eventsOf = (d: RunDeps, type: string) => d.store.listEvents(d.cfg.task.task_id).filter((e) => e.type === type);

/** The `replan` handoff of the agent, kept as an event so the planner can read it and a restart still knows the re-plan is owed. */
export function noteReplan(d: RunDeps, runLabel: string, blocker: string): void {
  const text = clip(sanitize(makeRedactor(d.agentEnv)(blocker)), MAX_BLOCKER).text;
  d.store.appendEvent({ taskId: d.cfg.task.task_id, type: REPLAN_EVENT, payload: { run: runLabel, blocker: text } });
}

/** A re-plan is owed while there are more `replan` requests than contract versions after the first. */
export function replanPending(d: RunDeps): boolean {
  return eventsOf(d, REPLAN_EVENT).length > Math.max(0, contractVersion(d.dossier) - 1);
}

/** The last request for a re-plan: rejections and objections count from here (0 when there was none). */
export function cycleStart(d: RunDeps): number {
  return eventsOf(d, REPLAN_EVENT).at(-1)?.seq ?? 0;
}

export function lastBlocker(d: RunDeps): string | undefined {
  return (eventsOf(d, REPLAN_EVENT).at(-1)?.payload as { blocker?: string } | undefined)?.blocker;
}

/** Written BEFORE the contract file: a crash between the two leaves an event for a version that does not exist yet, which `stepFloor` ignores. */
export function noteVersion(d: RunDeps, version: number, afterRun: number): void {
  d.store.appendEvent({ taskId: d.cfg.task.task_id, type: VERSION_EVENT, payload: { version, afterRun } satisfies VersionPayload });
}

/**
 * The runs whose checkpoints count for the newest contract. Step ids repeat across versions (`plan#1` again), so a
 * checkpoint made before version N was agreed cannot finish a step of version N: only runs after it count.
 */
export function stepFloor(d: RunDeps): number {
  const current = contractVersion(d.dossier);
  const last = eventsOf(d, VERSION_EVENT).filter((e) => (e.payload as VersionPayload).version === current).at(-1);
  return last === undefined ? 0 : (last.payload as VersionPayload).afterRun;
}

export function runNumber(label: string): number {
  const m = /^r-(\d+)$/.exec(label);
  return m === null ? 0 : Number(m[1]);
}
