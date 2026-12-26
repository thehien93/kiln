import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, latestVersion } from "../store/migrations.ts";
import { MAX_PAYLOAD_CHARS, METRIC_EVENT_TYPES } from "./events.ts";
import type { RawEvent } from "./events.ts";
import { buildInput } from "./input.ts";
import type { MetricInput, RawRows, RunRow } from "./input.ts";
import { MAX_LISTED } from "./limits.ts";
import type { Window } from "./window.ts";

export class ReadError extends Error {
  readonly code: "NO_DATABASE" | "NOT_A_KILN_DATABASE" | "SCHEMA_TOO_NEW";
  constructor(code: ReadError["code"], message: string) {
    super(message);
    this.name = "ReadError";
    this.code = code;
  }
}

/** The most event rows (and window tasks) one command reads. Reaching it is reported as "incomplete", never ignored. */
export const MAX_EVENTS = 100_000;
const MAX_STATES = 100;
const PROBE = 20;
const CHUNK = 400;
// The format `Date.prototype.toISOString` writes, which is how the store stamps rows: such stamps sort like time.
const TS = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z";
const TYPES = METRIC_EVENT_TYPES.map(() => "?").join(",");
const PAYLOAD = `CASE WHEN length(payload) > ${MAX_PAYLOAD_CHARS} THEN NULL ELSE payload END AS payload`;
const EVENT_COLS = `seq, task_id, run_id, type, at, ${PAYLOAD}`;

export type LoadOptions = { maxEvents?: number };

/**
 * Opens the engine's database for reading only: it never creates the file, never migrates and cannot write
 * (`readOnly` plus `query_only`). WAL readers do not block the engine's writer and the engine's open transaction does
 * not block them, so this works while `kiln run` holds the database.
 */
export function openReadOnly(path: string): DatabaseSync {
  if (!existsSync(path)) throw new ReadError("NO_DATABASE", `no database at ${path}: run a task first, or pass --home`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA query_only = ON");
    const v = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (v === 0) throw new ReadError("NOT_A_KILN_DATABASE", `${path} is not a kiln database (schema version 0)`);
    if (v > latestVersion(MIGRATIONS)) throw new ReadError("SCHEMA_TOO_NEW", `database schema version ${v} is newer than this build supports (${latestVersion(MIGRATIONS)}); upgrade kiln`);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

type Row = Record<string, unknown>;
type TaskRaw = RawRows["tasks"][number];
const toEvent = (r: Row): RawEvent => ({
  seq: r["seq"] as number, taskId: r["task_id"] as string, runId: (r["run_id"] as number | null) ?? null, type: r["type"] as string,
  at: r["at"] as string, payload: (r["payload"] as string | null) ?? null,
});

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

/** Runs `fn` in one read transaction, so every query sees the same snapshot. */
function snapshot<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN");
  try {
    return fn();
  } finally {
    db.exec("COMMIT");
  }
}

/** Events with a stamp that does not sort like time cannot be placed in a window: they are read apart so they are counted as malformed. */
function badStampEvents(db: DatabaseSync, types: readonly string[]): RawEvent[] {
  const marks = types.map(() => "?").join(",");
  return (db.prepare(`SELECT ${EVENT_COLS} FROM events WHERE type IN (${marks}) AND at NOT GLOB '${TS}' ORDER BY seq LIMIT ${PROBE}`).all(...types) as Row[]).map(toEvent);
}

function addUnique(into: Map<number, RawEvent>, rows: RawEvent[]): void {
  for (const r of rows) into.set(r.seq, r);
}

/** Events of the given tasks, all time, at most `cap` rows over all chunks. Returns true when the limit was hit. */
function eventsOfTasks(db: DatabaseSync, ids: readonly string[], types: readonly string[], cap: number, into: Map<number, RawEvent>): boolean {
  const tm = types.map(() => "?").join(",");
  for (const part of chunks(ids)) {
    const left = cap - into.size;
    const rows = db.prepare(`SELECT ${EVENT_COLS} FROM events WHERE task_id IN (${part.map(() => "?").join(",")}) AND type IN (${tm}) ORDER BY seq LIMIT ${left + 1}`)
      .all(...part, ...types) as Row[];
    addUnique(into, rows.slice(0, left).map(toEvent));
    if (rows.length > left) return true;
  }
  return false;
}

function tasksByIds(db: DatabaseSync, ids: readonly string[], into: Map<string, TaskRaw>): void {
  for (const part of chunks(ids)) {
    for (const t of db.prepare(`SELECT id, project, status, created_at FROM tasks WHERE id IN (${part.map(() => "?").join(",")})`).all(...part) as TaskRaw[]) into.set(t.id, t);
  }
}

function runsOfTasks(db: DatabaseSync, ids: readonly string[], cap: number): { runs: RunRow[]; hitLimit: boolean } {
  const runs: RunRow[] = [];
  for (const part of chunks(ids)) {
    const left = cap - runs.length;
    const rows = db.prepare(`SELECT id, task_id, role, reserved_at, ended_at, outcome FROM runs WHERE task_id IN (${part.map(() => "?").join(",")}) ORDER BY id LIMIT ${left + 1}`).all(...part) as Row[];
    for (const r of rows.slice(0, left)) {
      runs.push({ id: r["id"] as number, taskId: r["task_id"] as string, role: r["role"] as string, reservedAt: r["reserved_at"] as string, endedAt: (r["ended_at"] as string | null) ?? null, outcome: (r["outcome"] as string | null) ?? null });
    }
    if (rows.length > left) return { runs, hitLimit: true };
  }
  return { runs, hitLimit: false };
}

/** Since when the interventions are counted; null when the database has no such row (an older schema). */
function interventionsSince(db: DatabaseSync): Date | null {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'metric_epoch'").get();
  if (has === undefined) return null;
  const row = db.prepare("SELECT since FROM metric_epoch WHERE name = 'human_intervention'").get() as { since: string } | undefined;
  const d = row === undefined ? undefined : new Date(row.since);
  return d === undefined || Number.isNaN(d.getTime()) ? null : d;
}

/** The ids of every version of the given tasks (`<id>`, `<id>@v2`, ...): a task's interventions are those of all its versions. */
function withVersions(db: DatabaseSync, ids: readonly string[]): string[] {
  const out = new Set(ids);
  const bases = [...new Set(ids.map((id) => id.replace(/@v\d+$/, "")))];
  for (const b of bases) {
    const rows = db.prepare("SELECT id FROM tasks WHERE substr(id, 1, length(?)) = ? AND (length(id) = length(?) OR substr(id, length(?) + 1, 2) = '@v')").all(b, b, b, b) as Row[];
    for (const r of rows) out.add(r["id"] as string);
  }
  return [...out];
}

/**
 * Reads what the metrics of one window need and nothing more: the tasks created in the window, the tasks that have
 * a metric event in the window, and every metric event of those tasks (a merged task's cost, its earlier verifies
 * and its later revert may lie outside the window). Every query has a row limit; hitting one is reported in
 * `incomplete`, and the numbers are then partial.
 */
export function loadWindow(db: DatabaseSync, w: Window, opts: LoadOptions = {}): MetricInput {
  const cap = opts.maxEvents ?? MAX_EVENTS;
  const [from, to] = [w.from.toISOString(), w.to.toISOString()];
  return snapshot(db, () => {
    const truncated: string[] = [];
    const created = db.prepare(`SELECT id, project, status, created_at FROM tasks WHERE created_at >= ? AND created_at < ? ORDER BY id LIMIT ${cap + 1}`).all(from, to) as TaskRaw[];
    if (created.length > cap) truncated.push(`tasks: more than ${cap} tasks were created in the window; the rest were not read`);
    const badTasks = db.prepare(`SELECT id, project, status, created_at FROM tasks WHERE created_at NOT GLOB '${TS}' ORDER BY id LIMIT ${PROBE}`).all() as TaskRaw[];
    const active = (db.prepare(`SELECT DISTINCT task_id FROM events WHERE type IN (${TYPES}) AND at >= ? AND at < ? ORDER BY task_id LIMIT ${cap + 1}`)
      .all(...METRIC_EVENT_TYPES, from, to) as Row[]).map((r) => r["task_id"] as string);
    if (active.length > cap) truncated.push(`events: more than ${cap} tasks have events in the window; the rest were not read`);
    const tasks = new Map<string, TaskRaw>(created.slice(0, cap).map((t) => [t.id, t]));
    for (const t of badTasks) tasks.set(t.id, t);
    tasksByIds(db, active.slice(0, cap).filter((id) => !tasks.has(id)), tasks);
    const events = new Map<number, RawEvent>();
    const ids = withVersions(db, [...new Set([...created.slice(0, cap).map((t) => t.id), ...active.slice(0, cap)])]);
    tasksByIds(db, ids.filter((id) => !tasks.has(id)), tasks);
    if (eventsOfTasks(db, ids, METRIC_EVENT_TYPES, cap, events)) truncated.push(`events: more than ${cap} events matched; the rest were not read`);
    addUnique(events, badStampEvents(db, METRIC_EVENT_TYPES));
    const runs = runsOfTasks(db, ids, cap);
    if (runs.hitLimit) truncated.push(`runs: more than ${cap} runs matched; the rest were not read`);
    return buildInput({ tasks: [...tasks.values()], runs: runs.runs, events: [...events.values()], truncated }, [], interventionsSince(db));
  });
}

export type StatusRows = {
  stateCounts: [string, number][];
  blockedTotal: number;
  blocked: { id: string; project: string }[];
  runsTotal: number;
  runs: RunRow[];
  /** Cost events of the day and the block events of the listed blocked tasks. */
  input: MetricInput;
};

/** What `kiln status` needs: counts by SQL, the first MAX_LISTED blocked tasks and open runs, the day's cost events. */
export function loadStatus(db: DatabaseSync, today: Window, opts: LoadOptions = {}): StatusRows {
  const cap = opts.maxEvents ?? MAX_EVENTS;
  const [from, to] = [today.from.toISOString(), today.to.toISOString()];
  return snapshot(db, () => {
    const truncated: string[] = [];
    const counts = (db.prepare(`SELECT status, count(*) AS n FROM tasks GROUP BY status ORDER BY status LIMIT ${MAX_STATES + 1}`).all() as Row[]).map((r): [string, number] => [r["status"] as string, r["n"] as number]);
    if (counts.length > MAX_STATES) {
      counts.length = MAX_STATES;
      truncated.push(`tasks: more than ${MAX_STATES} different states; the rest are not listed`);
    }
    const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
    const blocked = (db.prepare(`SELECT id, project FROM tasks WHERE status = 'BLOCKED' ORDER BY id LIMIT ${MAX_LISTED}`).all() as Row[]).map((r) => ({ id: r["id"] as string, project: r["project"] as string }));
    const runs = (db.prepare(`SELECT id, task_id, role, reserved_at FROM runs WHERE ended_at IS NULL ORDER BY id LIMIT ${MAX_LISTED}`).all() as Row[]).map((r): RunRow => ({
      id: r["id"] as number, taskId: r["task_id"] as string, role: r["role"] as string, reservedAt: r["reserved_at"] as string, endedAt: null, outcome: null,
    }));
    const events = new Map<number, RawEvent>();
    const day = db.prepare(`SELECT ${EVENT_COLS} FROM events WHERE type = 'run.cost' AND at >= ? AND at < ? ORDER BY seq LIMIT ${cap + 1}`).all(from, to) as Row[];
    addUnique(events, day.slice(0, cap).map(toEvent));
    if (day.length > cap) truncated.push(`events: more than ${cap} cost events today; the cost shown is partial`);
    addUnique(events, badStampEvents(db, ["run.cost"]));
    if (eventsOfTasks(db, blocked.map((b) => b.id), ["task.blocked", "task.transition"], cap, events)) truncated.push(`events: more than ${cap} block events; the reasons shown may be partial`);
    return {
      stateCounts: counts, blockedTotal: count("SELECT count(*) AS n FROM tasks WHERE status = 'BLOCKED'"), blocked,
      runsTotal: count("SELECT count(*) AS n FROM runs WHERE ended_at IS NULL"), runs,
      input: buildInput({ tasks: [], runs: [], events: [...events.values()], truncated }),
    };
  });
}
