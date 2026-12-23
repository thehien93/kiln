import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, latestVersion } from "../store/migrations.ts";
import { MAX_PAYLOAD_CHARS, METRIC_EVENT_TYPES } from "./events.ts";
import type { RawEvent } from "./events.ts";
import { buildInput } from "./input.ts";
import type { MetricInput, RawRows } from "./input.ts";

export class ReadError extends Error {
  readonly code: "NO_DATABASE" | "NOT_A_KILN_DATABASE" | "SCHEMA_TOO_NEW";
  constructor(code: ReadError["code"], message: string) {
    super(message);
    this.name = "ReadError";
    this.code = code;
  }
}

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

/** Reads the rows in one read transaction, so the three tables are a consistent snapshot. */
export function readRows(db: DatabaseSync): RawRows {
  const marks = METRIC_EVENT_TYPES.map(() => "?").join(",");
  db.exec("BEGIN");
  try {
    const tasks = db.prepare("SELECT id, project, status, created_at FROM tasks ORDER BY id").all() as RawRows["tasks"];
    const runs = (db.prepare("SELECT id, task_id, role, reserved_at, ended_at, outcome FROM runs ORDER BY id").all() as Record<string, unknown>[]).map((r) => ({
      id: r["id"] as number, taskId: r["task_id"] as string, role: r["role"] as string, reservedAt: r["reserved_at"] as string,
      endedAt: (r["ended_at"] as string | null) ?? null, outcome: (r["outcome"] as string | null) ?? null,
    }));
    const events = (db.prepare(
      `SELECT seq, task_id, run_id, type, at, CASE WHEN length(payload) > ${MAX_PAYLOAD_CHARS} THEN NULL ELSE payload END AS payload FROM events WHERE type IN (${marks}) ORDER BY seq`,
    ).all(...METRIC_EVENT_TYPES) as Record<string, unknown>[]).map((r): RawEvent => ({
      seq: r["seq"] as number, taskId: r["task_id"] as string, runId: (r["run_id"] as number | null) ?? null, type: r["type"] as string,
      at: r["at"] as string, payload: (r["payload"] as string | null) ?? null,
    }));
    return { tasks, runs, events };
  } finally {
    db.exec("COMMIT");
  }
}

export function loadMetricInput(db: DatabaseSync): MetricInput {
  return buildInput(readRows(db));
}
