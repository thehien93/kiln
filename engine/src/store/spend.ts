import type { DatabaseSync } from "node:sqlite";
import type { SpendScope, SpendTotal } from "./types.ts";

// An event amount counts only when its payload is JSON with a number `usd` between 0 and MAX_USD. Anything else
// (not JSON, a string, null, negative, huge) counts as absent, so the run falls back to its reservation. CASE is nested
// because json_type raises on text that is not JSON and AND does not promise to stop early.
const AMOUNT = `CASE WHEN json_valid(e.payload) THEN (CASE WHEN json_type(e.payload, '$.usd') IN ('integer', 'real') THEN json_extract(e.payload, '$.usd') END) END`;
const MAX_USD = 1e9;

/** A person resumed a blocked task (spec 4.2, line 326): its budget is filled up once. Payload `{ afterRunId }`: runs up to that id, and the costs written before the event, no longer count for the TASK. */
export const BUDGET_REFILL_EVENT = "task.budget_refill";

/**
 * Where the spend of a task starts counting again: after its newest refill. By run id and event sequence, never by time (one instant can hold
 * many writes). A refill that is not well formed refills nothing: the whole spend counts (fail closed).
 */
function refillBaseline(db: DatabaseSync, taskId: string): { afterRunId: number; afterSeq: number } {
  const row = db.prepare("SELECT seq, payload FROM events WHERE task_id = ? AND type = ? ORDER BY seq DESC LIMIT 1").get(taskId, BUDGET_REFILL_EVENT) as { seq: number; payload: string } | undefined;
  if (row === undefined) return { afterRunId: 0, afterSeq: 0 };
  try {
    const after = (JSON.parse(row.payload) as { afterRunId?: unknown } | null)?.afterRunId;
    if (typeof after === "number" && Number.isSafeInteger(after) && after >= 0) return { afterRunId: after, afterSeq: Number(row.seq) };
  } catch { /* a payload that is not JSON refills nothing */ }
  return { afterRunId: 0, afterSeq: 0 };
}

const COST = `(SELECT sum(v) FROM (SELECT ${AMOUNT} AS v FROM events e WHERE e.task_id = p.task_id AND e.run_id = p.id AND e.type = 'run.cost') WHERE v BETWEEN 0 AND ${MAX_USD})`;
const RESERVED = `(SELECT v FROM (SELECT ${AMOUNT} AS v, e.seq AS seq FROM events e WHERE e.task_id = p.task_id AND e.run_id = p.id AND e.type = 'run.reserved') WHERE v BETWEEN 0 AND ${MAX_USD} ORDER BY seq DESC LIMIT 1)`;

/**
 * Sum, in SQL, what the runs of a project (or one task) count for: per run its reported cost, else its latest reserved
 * maximum, else `fallbackUsd`; plus `run.cost` events that belong to no run. Runs overlapping the span count in full
 * (overcounting is the safe side). At most `limit` runs are read: a longer list sets `truncated` and no amount can be trusted.
 */
export function spendWithin(db: DatabaseSync, scope: SpendScope): SpendTotal {
  if (!Number.isInteger(scope.limit) || scope.limit < 1) throw new RangeError("limit must be a positive integer");
  const task = scope.taskId ?? null;
  const start = scope.startIso ?? null;
  const end = scope.endIso ?? null;
  // Only the spend of ONE task is refilled; the day and the project count everything.
  const from = task === null ? { afterRunId: 0, afterSeq: 0 } : refillBaseline(db, task);
  const runs = db.prepare(
    `WITH p AS (
       SELECT r.id AS id, r.task_id AS task_id FROM runs r JOIN tasks t ON t.id = r.task_id
       WHERE t.project = ? AND (? IS NULL OR t.id = ?) AND r.id > ? AND (? IS NULL OR r.reserved_at < ?) AND (? IS NULL OR r.ended_at IS NULL OR r.ended_at >= ?)
       ORDER BY r.id LIMIT ?)
     SELECT count(*) AS n, coalesce(sum(coalesce(c, rs, ?)), 0) AS usd FROM (SELECT ${COST} AS c, ${RESERVED} AS rs FROM p)`,
  ).get(scope.project, task, task, from.afterRunId, end, end, start, start, scope.limit + 1, scope.fallbackUsd) as { n: number; usd: number };
  const stray = db.prepare(
    `SELECT count(*) AS n, coalesce(sum(CASE WHEN v BETWEEN 0 AND ${MAX_USD} THEN v END), 0) AS usd FROM (
       SELECT ${AMOUNT} AS v FROM events e JOIN tasks t ON t.id = e.task_id
       WHERE e.run_id IS NULL AND e.type = 'run.cost' AND t.project = ? AND (? IS NULL OR t.id = ?) AND e.seq > ? AND (? IS NULL OR e.at >= ?) AND (? IS NULL OR e.at < ?)
       ORDER BY e.seq LIMIT ?)`,
  ).get(scope.project, task, task, from.afterSeq, start, start, end, end, scope.limit + 1) as { n: number; usd: number };
  return { usd: runs.usd + stray.usd, runs: Math.min(runs.n, scope.limit) + Math.min(stray.n, scope.limit), truncated: runs.n > scope.limit || stray.n > scope.limit };
}

/** The latest valid reserved maximum of one run (`run.reserved`), or undefined. One row at most. */
export function reservedUsdOfRun(db: DatabaseSync, runId: number): number | undefined {
  const row = db.prepare(
    `SELECT v FROM (SELECT ${AMOUNT} AS v, e.seq AS seq FROM events e WHERE e.run_id = ? AND e.type = 'run.reserved') WHERE v BETWEEN 0 AND ${MAX_USD} ORDER BY seq DESC LIMIT 1`,
  ).get(runId) as { v: number } | undefined;
  return row?.v;
}

/** Runs of a project that were reserved before `beforeIso` and never ended (a crash that recovery has not closed yet). At most `limit` ids, and the true count. */
export function openRunsBefore(db: DatabaseSync, project: string, beforeIso: string, limit: number): { ids: number[]; count: number } {
  const count = (db.prepare("SELECT count(*) AS n FROM runs r JOIN tasks t ON t.id = r.task_id WHERE t.project = ? AND r.ended_at IS NULL AND r.reserved_at < ?").get(project, beforeIso) as { n: number }).n;
  const ids = (db.prepare("SELECT r.id AS id FROM runs r JOIN tasks t ON t.id = r.task_id WHERE t.project = ? AND r.ended_at IS NULL AND r.reserved_at < ? ORDER BY r.id LIMIT ?").all(project, beforeIso, limit) as { id: number }[]).map((r) => r.id);
  return { ids, count };
}
