import type { MetricInput } from "./input.ts";
import { computeMetrics } from "./metrics.ts";
import { renderReport } from "./render.ts";
import { dayWindow, inWindow } from "./window.ts";

/** Pure: the daily report of one calendar day in one zone, from validated rows. */
export function buildReport(input: MetricInput, date: string, tz: string): string {
  const window = dayWindow(date, tz);
  const mergedTasks = new Set<string>();
  for (const e of input.events) if (e.type === "task.merged" && !mergedTasks.has(e.taskId) && inWindow(e.at, window)) mergedTasks.add(e.taskId);
  const costUsd = input.events.reduce((s, e) => s + (e.type === "run.cost" && inWindow(e.at, window) ? e.usd : 0), 0);
  const unclassified = input.events.filter((e) => e.type === "task.blocked" && e.failureClass === undefined && inWindow(e.at, window)).length;
  const blocked = input.events.flatMap((e) => (e.type === "task.blocked" && inWindow(e.at, window) ? [{ taskId: e.taskId, reason: e.reason }] : []));
  return renderReport({
    date, window, metrics: computeMetrics(input, window), created: input.tasks.filter((t) => t.createdAt !== null && inWindow(t.createdAt, window)).length,
    merged: mergedTasks.size, costUsd, blocked, unclassified, malformed: input.malformed, incomplete: input.incomplete,
  });
}
