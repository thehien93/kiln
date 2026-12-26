import { METRIC_EVENT_TYPES, parseEvent } from "./events.ts";
import type { Malformed, ParsedEvent, RawEvent } from "./events.ts";

export type TaskRow = { id: string; project: string; status: string; createdAt: Date | null };
export type RunRow = { id: number; taskId: string; role: string; reservedAt: string; endedAt: string | null; outcome: string | null };
/** A person's judgement of one evaluator reject: was the reject right? No event carries it yet, so the loader never fills it. */
export type EvaluatorLabel = { taskId: string; headSha: string; correct: boolean };
export type RawRows = {
  tasks: { id: string; project: string; status: string; created_at: string }[];
  runs: RunRow[];
  events: RawEvent[];
  /** One line for every query that hit its row limit: the rows are then not all there. */
  truncated: string[];
};

/** What every metric is computed from: validated rows, the rows that failed validation, and what was not read. */
export type MetricInput = {
  tasks: TaskRow[]; runs: RunRow[]; events: ParsedEvent[]; malformed: Malformed[]; incomplete: string[]; labels: EvaluatorLabel[];
  /**
   * Since when every act of a person is counted (migration 10). A Date: from then on; `null`: the database does not say (an older schema),
   * so no window can be trusted; absent (a test that builds the input by hand): from the beginning.
   */
  interventionsSince?: Date | null;
};

/** Pure: validates raw rows. Events of a type the metrics do not read are ignored; those they read are checked. */
export function buildInput(raw: RawRows, labels: EvaluatorLabel[] = [], interventionsSince?: Date | null): MetricInput {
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
  return { tasks, runs: raw.runs, events: events.sort((a, b) => a.seq - b.seq), malformed, incomplete: raw.truncated, labels, ...(interventionsSince === undefined ? {} : { interventionsSince }) };
}
