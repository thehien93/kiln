import type { MetricInput } from "./input.ts";
import type { StatusRows } from "./load.ts";
import { dateOf, dayWindow, inWindow } from "./window.ts";

export { MAX_LISTED } from "./limits.ts";

export type BlockedTask = { taskId: string; project: string; reason: string; detail: string; failureClass: string };
export type RunningRun = { taskId: string; role: string; since: string };
export type SwitchLike = { name: string; source: string; at: string };

export type Snapshot = {
  tasksPerState: [string, number][];
  runsTotal: number;
  runsInProgress: RunningRun[];
  blockedTotal: number;
  blocked: BlockedTask[];
  switches: SwitchLike[];
  costToday: { usd: number; date: string; tz: string };
  malformed: MetricInput["malformed"];
  /** Why the numbers may be partial: every query that reached its row limit. Empty when everything was read. */
  incomplete: string[];
};

/** The reason a task is blocked: the newest `task.blocked` event, or a transition to BLOCKED that carries a reason. */
function blockReason(input: MetricInput, taskId: string): { reason: string; detail: string; failureClass: string } {
  let found = { reason: "unknown (no task.blocked event)", detail: "", failureClass: "none" };
  for (const e of input.events) {
    if (e.taskId !== taskId) continue;
    if (e.type === "task.blocked") found = { reason: e.reason, detail: e.detail, failureClass: e.failureClass ?? "none" };
    else if (e.type === "task.transition" && e.to === "BLOCKED") found = { reason: e.reason ?? "unknown", detail: e.detail, failureClass: e.failureClass ?? "none" };
  }
  return found;
}

/** Pure: what `kiln status` shows. */
export function buildSnapshot(rows: StatusRows, switches: SwitchLike[], now: Date, tz: string): Snapshot {
  const date = dateOf(now, tz);
  const day = dayWindow(date, tz);
  const input = rows.input;
  return {
    tasksPerState: rows.stateCounts,
    runsTotal: rows.runsTotal,
    runsInProgress: rows.runs.map((r) => ({ taskId: r.taskId, role: r.role, since: r.reservedAt })),
    blockedTotal: rows.blockedTotal,
    blocked: rows.blocked.map((t) => ({ taskId: t.id, project: t.project, ...blockReason(input, t.id) })),
    switches,
    costToday: { usd: input.events.reduce((s, e) => s + (e.type === "run.cost" && inWindow(e.at, day) ? e.usd : 0), 0), date, tz },
    malformed: input.malformed,
    incomplete: input.incomplete,
  };
}
