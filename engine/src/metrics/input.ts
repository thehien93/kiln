import { METRIC_EVENT_TYPES, parseEvent } from "./events.ts";
import type { Malformed, ParsedEvent, RawEvent } from "./events.ts";

export type TaskRow = { id: string; project: string; status: string; createdAt: Date | null };
export type RunRow = { id: number; taskId: string; role: string; reservedAt: string; endedAt: string | null; outcome: string | null };
export type RawRows = {
  tasks: { id: string; project: string; status: string; created_at: string }[];
  runs: RunRow[];
  events: RawEvent[];
};

/** What every metric is computed from: validated rows plus the rows that failed validation. */
export type MetricInput = { tasks: TaskRow[]; runs: RunRow[]; events: ParsedEvent[]; malformed: Malformed[] };

/** Pure: validates raw rows. Events of a type the metrics do not read are ignored; those they read are checked. */
export function buildInput(raw: RawRows): MetricInput {
  const malformed: Malformed[] = [];
  const tasks = raw.tasks.map((t): TaskRow => {
    const d = new Date(t.created_at);
    if (Number.isNaN(d.getTime())) malformed.push({ kind: "task", id: t.id, type: "tasks", why: "created_at is not a timestamp" });
    return { id: t.id, project: t.project, status: t.status, createdAt: Number.isNaN(d.getTime()) ? null : d };
  });
  const known: ReadonlySet<string> = new Set(METRIC_EVENT_TYPES);
  const events: ParsedEvent[] = [];
  for (const r of raw.events) {
    if (!known.has(r.type)) continue;
    const p = parseEvent(r);
    if (p.ok) events.push(p.event);
    else malformed.push(p.bad);
  }
  return { tasks, runs: raw.runs, events: events.sort((a, b) => a.seq - b.seq), malformed };
}
