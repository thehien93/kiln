import type { MetricInput } from "./input.ts";
import { dateOf, dayWindow, inWindow } from "./window.ts";
import type { Window } from "./window.ts";

export const MAX_LISTED = 50;

export type BlockedTask = { taskId: string; project: string; reason: string; detail: string };
export type RunningRun = { taskId: string; role: string; since: string };
export type SwitchLike = { name: string; source: string; at: string };

export type Snapshot = {
  tasksPerState: [string, number][];
  runsInProgress: RunningRun[];
  blocked: BlockedTask[];
  switches: SwitchLike[];
  costToday: { usd: number; date: string; tz: string };
  malformed: MetricInput["malformed"];
};

function costIn(input: MetricInput, w: Window): number {
  return input.events.filter((e) => e.type === "run.cost" && inWindow(e.at, w)).reduce((s, e) => s + (e.type === "run.cost" ? e.usd : 0), 0);
}

/** The reason a task is blocked: the newest `task.blocked` event, or a transition to BLOCKED that carries a reason. */
function blockReason(input: MetricInput, taskId: string): { reason: string; detail: string } {
  let found = { reason: "unknown (no task.blocked event)", detail: "" };
  for (const e of input.events) {
    if (e.taskId !== taskId) continue;
    if (e.type === "task.blocked") found = { reason: e.reason, detail: e.detail };
    else if (e.type === "task.transition" && e.to === "BLOCKED" && e.reason !== undefined) found = { reason: e.reason, detail: "" };
  }
  return found;
}

/** Pure: what `kiln status` shows. Lists are cut at MAX_LISTED by the renderer, which also says how many were left out. */
export function buildSnapshot(input: MetricInput, switches: SwitchLike[], now: Date, tz: string): Snapshot {
  const counts = new Map<string, number>();
  for (const t of input.tasks) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
  const date = dateOf(now, tz);
  return {
    tasksPerState: [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    runsInProgress: input.runs.filter((r) => r.endedAt === null).map((r) => ({ taskId: r.taskId, role: r.role, since: r.reservedAt })),
    blocked: input.tasks.filter((t) => t.status === "BLOCKED").map((t) => ({ taskId: t.id, project: t.project, ...blockReason(input, t.id) })),
    switches,
    costToday: { usd: costIn(input, dayWindow(date, tz)), date, tz },
    malformed: input.malformed,
  };
}
