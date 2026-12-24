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
  /** RUNNING only: plan | implement | rebase. */
  stage: string | null;
  /** Where the task re-enters after QUEUED or BLOCKED: a stage or `verify`. */
  resumeStage: string | null;
  mergeLaps: number;
  leaseOwner: string | null;
  leaseUntil: string | null;
  /** Task version, the N of task_id@vN. */
  version: number;
  ticketHash: string | null;
  /** Fencing token of the lease (spec 4.3); see Store.withFence. */
  fence: number;
  /** Higher is dispatched first. */
  priority: number;
  /** Not dispatched before this time (backoff); null when free. */
  notBefore: string | null;
  prNumber: number | null;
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
    stage: (r.stage as string | null) ?? null,
    resumeStage: (r.resume_stage as string | null) ?? null,
    mergeLaps: r.merge_laps as number,
    leaseOwner: (r.lease_owner as string | null) ?? null,
    leaseUntil: (r.lease_until as string | null) ?? null,
    version: r.version as number,
    ticketHash: (r.ticket_hash as string | null) ?? null,
    fence: r.fence as number,
    priority: r.priority as number,
    notBefore: (r.not_before as string | null) ?? null,
    prNumber: (r.pr_number as number | null) ?? null,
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


export interface SpendScope {
  project: string;
  taskId?: string;
  /** A run counts when it overlaps [startIso, endIso): reserved before endIso and not ended before startIso. Both absent: every run. */
  startIso?: string;
  endIso?: string;
  /** What a run with neither a valid cost nor a valid reservation counts for. */
  fallbackUsd: number;
  /** At most this many runs are summed; one more and `truncated` is true. */
  limit: number;
}

export interface SpendTotal {
  usd: number;
  runs: number;
  /** More than `limit` runs (or stray cost events) matched: `usd` is a lower bound and must not be used to allow anything. */
  truncated: boolean;
}
