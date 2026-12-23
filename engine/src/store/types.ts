import { StoreError } from "./errors.ts";
import type { Migration } from "./migrations.ts";

export type Clock = () => Date;

export interface OpenStoreOptions {
  clock: Clock;
  /** Milliseconds a task lock stays valid without renew. Default 10 minutes. */
  lockTtlMs?: number;
  /** Milliseconds to wait on another writer before BUSY. Default 5000. */
  busyTimeoutMs?: number;
  /** Test hook: replace the migration list. */
  migrations?: readonly Migration[];
}

export interface Task {
  id: string;
  project: string;
  status: string;
  attempts: number;
  infra: number;
  /** Count of reserved runs, derived from the runs table. */
  runs: number;
  maxRuns: number;
  createdAt: string;
  updatedAt: string;
}

export interface Run {
  id: number;
  taskId: string;
  seq: number;
  role: string;
  reservedAt: string;
  endedAt: string | null;
  outcome: string | null;
}

export interface StoreEvent {
  seq: number;
  taskId: string;
  runId: number | null;
  type: string;
  payload: unknown;
  at: string;
}

export interface HandoffRecord {
  taskId: string;
  number: number;
  runId: number;
  path: string;
  checksum: string;
  at: string;
}

export interface PushState {
  project: string;
  ref: string;
  pendingPushSha: string | null;
  lastPushedSha: string | null;
}

export type ReconcileOutcome = "clean" | "promoted" | "cleared" | "foreign" | "missing";

export type Row = Record<string, unknown>;

export const taskSelect = `SELECT t.*, (SELECT count(*) FROM runs r WHERE r.task_id = t.id) AS runs FROM tasks t`;

export function toTask(r: Row): Task {
  return {
    id: r.id as string,
    project: r.project as string,
    status: r.status as string,
    attempts: r.attempts as number,
    infra: r.infra as number,
    runs: r.runs as number,
    maxRuns: r.max_runs as number,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export function toRun(r: Row): Run {
  return {
    id: r.id as number,
    taskId: r.task_id as string,
    seq: r.seq as number,
    role: r.role as string,
    reservedAt: r.reserved_at as string,
    endedAt: (r.ended_at as string | null) ?? null,
    outcome: (r.outcome as string | null) ?? null,
  };
}

export function toPush(project: string, ref: string, r: Row | undefined): PushState {
  return {
    project,
    ref,
    pendingPushSha: (r?.pending_push_sha as string | null | undefined) ?? null,
    lastPushedSha: (r?.last_pushed_sha as string | null | undefined) ?? null,
  };
}

export function requireText(name: string, value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new StoreError("INVALID_ARGUMENT", `${name} must be a non-empty string`);
  }
}


export interface SpendRun {
  runId: number;
  taskId: string;
  reservedAt: string;
  events: { type: string; payload: unknown }[];
}

/** A payload that is not valid JSON reads as null (the budget then counts the run at its reserved maximum). */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
