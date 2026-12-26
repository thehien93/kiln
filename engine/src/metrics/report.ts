import type { MetricInput } from "./input.ts";
import { blocksIn } from "./blocks.ts";
import { computeMetrics, projectActsIn } from "./metrics.ts";
import { renderReport } from "./render.ts";
import { dayWindow, inWindow } from "./window.ts";

/** Pure: the daily report of one calendar day in one zone, from validated rows. */
export function buildReport(input: MetricInput, date: string, tz: string): string {
  const window = dayWindow(date, tz);
  const mergedTasks = new Set<string>();
  for (const e of input.events) if (e.type === "task.merged" && !mergedTasks.has(e.taskId) && inWindow(e.at, window)) mergedTasks.add(e.taskId);
  const costUsd = input.events.reduce((s, e) => s + (e.type === "run.cost" && inWindow(e.at, window) ? e.usd : 0), 0);
  const unclassified = input.events.filter((e) => e.type === "task.blocked" && e.failureClass === undefined && inWindow(e.at, window)).length;
  const unknownInterventions = input.events.filter((e) => e.type === "human.intervention" && e.by === "unknown" && inWindow(e.at, window)).length;
  const projectActs: Record<string, number> = {};
  for (const h of projectActsIn(input, window)) projectActs[h.kind] = (projectActs[h.kind] ?? 0) + 1;
  const blocked = blocksIn(input.events, window).map((b) => ({ taskId: b.taskId, reason: b.reason }));
  return renderReport({
    date, window, metrics: computeMetrics(input, window), created: input.tasks.filter((t) => t.createdAt !== null && inWindow(t.createdAt, window)).length,
    merged: mergedTasks.size, costUsd, blocked, unclassified, unknownInterventions, projectActs, malformed: input.malformed, incomplete: input.incomplete,
  });
}
