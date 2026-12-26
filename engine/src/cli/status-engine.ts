import type { DatabaseSync } from "node:sqlite";
import { cleanText } from "../metrics/index.ts";
import { projectBreaker } from "../recovery/index.ts";
import type { StoreEvent } from "../store/index.ts";

const MAX_PROJECTS = 20;
const SHOWN = 5;

type Source = { listProjectEvents(project: string, types: readonly string[], limit: number): StoreEvent[] };

/** The same query as `Store.listProjectEvents`, through a read-only handle. */
function eventsOf(db: DatabaseSync): Source {
  return {
    listProjectEvents: (project, types, limit) =>
      (db.prepare(`SELECT e.* FROM events e JOIN tasks t ON t.id = e.task_id WHERE t.project = ? AND e.type IN (${types.map(() => "?").join(",")}) ORDER BY e.seq DESC LIMIT ?`).all(project, ...types, limit) as Record<string, unknown>[])
        .map((r) => ({ seq: r.seq as number, taskId: r.task_id as string, runId: (r.run_id as number | null) ?? null, type: r.type as string, payload: JSON.parse(r.payload as string), at: r.at as string })),
  };
}

const hasTable = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/**
 * What stops or troubles the engine of each project: the circuit breaker (the reason, and the command that resets it) and the
 * newest engine events (a failed tick, a worker that threw, why the dispatch stopped). Read only.
 */
export function engineLines(db: DatabaseSync): string[] {
  const projects = (db.prepare(`SELECT DISTINCT project FROM tasks ORDER BY project LIMIT ${MAX_PROJECTS + 1}`).all() as { project: string }[]).map((r) => r.project);
  const out = ["", "Engine:"];
  if (projects.length === 0) return [...out, "  (no projects)"];
  const source = eventsOf(db);
  for (const project of projects.slice(0, MAX_PROJECTS)) {
    const name = cleanText(project, 60);
    const b = projectBreaker(source, project);
    out.push(b.status === "closed"
      ? `  ${name}: breaker closed`
      : `  ${name}: dispatch stopped by the breaker (${b.status}): ${cleanText(b.notice, 200)}. A person resets it with: kiln breaker reset --project ${name}`);
    if (!hasTable(db, "engine_events")) continue;
    const rows = db.prepare("SELECT kind, task_id, text, at FROM engine_events WHERE project = ? ORDER BY seq DESC LIMIT ?").all(project, SHOWN + 1) as { kind: string; task_id: string | null; text: string; at: string }[];
    for (const r of rows.slice(0, SHOWN)) out.push(`    ${cleanText(r.at, 30)} ${cleanText(r.kind, 40)}${r.task_id === null ? "" : ` (${cleanText(r.task_id, 100)})`}: ${cleanText(r.text, 300)}`);
    if (rows.length > SHOWN) out.push("    ... older engine events are not shown");
  }
  if (projects.length > MAX_PROJECTS) out.push(`  ... and more projects than the ${MAX_PROJECTS} listed`);
  return out;
}

