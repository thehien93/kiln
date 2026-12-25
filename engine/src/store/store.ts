import { DatabaseSync } from "node:sqlite";
import { StoreError, wrapSqliteError } from "./errors.ts";
import { MIGRATIONS, migrate, type Migration } from "./migrations.ts";
import { acquireLock, assertLockHeld, releaseLock, renewLock, type TaskLock } from "./lock.ts";
import { openRunsBefore, reservedUsdOfRun, spendWithin } from "./spend.ts";
import { writeTransition, type TransitionCommit } from "./transition.ts";
import { requireText, taskSelect, toPush, toRun, toTask, type Row } from "./types.ts";
import type { Clock, HandoffRecord, SpendScope, SpendTotal, OpenStoreOptions, PushState, ReconcileOutcome, Run, StoreEvent, Task } from "./types.ts";

export const DEFAULT_LOCK_TTL_MS = 10 * 60_000;
export const MAX_PROJECT_EVENTS = 10_000;
export const MAX_EVENT_TYPES = 32;

export class Store {
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #lockTtlMs: number;
  #txDepth = 0;

  private constructor(db: DatabaseSync, opts: OpenStoreOptions) {
    this.#db = db;
    this.#clock = opts.clock;
    this.#lockTtlMs = opts.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  }

  /** How long a task lock lives without a renewal. */
  get lockTtlMs(): number {
    return this.#lockTtlMs;
  }

  /**
   * Open (creating and migrating if needed). Fails with SCHEMA_TOO_NEW when the
   * file was written by a newer kiln, before anything else is touched.
   */
  static open(path: string, opts: OpenStoreOptions): Store {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path);
      db.exec(`PRAGMA busy_timeout = ${Math.trunc(opts.busyTimeoutMs ?? 5000)}`);
      db.exec("PRAGMA foreign_keys = ON");
      migrate(db, opts.migrations ?? MIGRATIONS);
      // Set after the version check so a too-new file is never switched to WAL.
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = FULL");
      return new Store(db, opts);
    } catch (err) {
      try {
        db?.close();
      } catch {
        // closing a half-open handle must not hide the real error
      }
      throw wrapSqliteError(err);
    }
  }

  close(): void {
    this.#db.close();
  }

  #now(): string {
    return this.#clock().toISOString();
  }

  /** Run fn in one IMMEDIATE transaction (takes the write lock up front). */
  #tx<T>(fn: () => T): T {
    // Inside withFence the transaction is already open: the inner call joins it (one commit, one rollback).
    if (this.#txDepth > 0) return fn();
    try {
      this.#db.exec("BEGIN IMMEDIATE");
    } catch (err) {
      throw wrapSqliteError(err);
    }
    try {
      this.#txDepth = 1;
      const out = fn();
      this.#txDepth = 0;
      this.#db.exec("COMMIT");
      return out;
    } catch (err) {
      this.#txDepth = 0;
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // already rolled back by SQLite
      }
      throw wrapSqliteError(err);
    }
  }

  #call<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      throw wrapSqliteError(err);
    }
  }

  // tasks

  createTask(input: { id: string; project: string; maxRuns: number; status?: string; priority?: number }): Task {
    requireText("id", input.id);
    requireText("project", input.project);
    if (!Number.isInteger(input.maxRuns) || input.maxRuns < 0) {
      throw new StoreError("INVALID_ARGUMENT", "maxRuns must be a non-negative integer");
    }
    const now = this.#now();
    return this.#tx(() => {
      if (this.#db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(input.id)) {
        throw new StoreError("TASK_EXISTS", `task ${input.id} already exists`, { taskId: input.id });
      }
      // `priority` exists from migration 3 on: a database still at an older version (migration tests) is written without it.
      if (input.priority === undefined) {
        this.#db
          .prepare("INSERT INTO tasks (id, project, status, max_runs, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(input.id, input.project, input.status ?? "INTAKE", input.maxRuns, now, now);
      } else {
        this.#db
          .prepare("INSERT INTO tasks (id, project, status, max_runs, priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(input.id, input.project, input.status ?? "INTAKE", input.maxRuns, input.priority, now, now);
      }
      return this.#requireTask(input.id);
    });
  }

  getTask(id: string): Task | undefined {
    return this.#call(() => {
      const r = this.#db.prepare(`${taskSelect} WHERE t.id = ?`).get(id) as Row | undefined;
      return r ? toTask(r) : undefined;
    });
  }

  /**
   * The ids of the tasks of `project` that may be using the engine's resources right now: a live lease, an open run, or a status in which a
   * worker holds a slot (PREPARING, RUNNING, VERIFYING, EVALUATING). An over-count is safe (nothing of such a task is swept); an under-count is not.
   */
  listBusyTaskIds(project: string): string[] {
    return this.#call(() => (this.#db.prepare(
      `SELECT id FROM tasks WHERE project = ? AND (
         (lease_owner IS NOT NULL AND lease_until >= ?) OR status IN ('PREPARING','RUNNING','VERIFYING','EVALUATING')
         OR id IN (SELECT task_id FROM runs WHERE ended_at IS NULL)) ORDER BY id`,
    ).all(project, this.#now()) as { id: string }[]).map((r) => r.id));
  }

  /**
   * The next version of a task (spec 3): a new row in INTAKE, so the readiness gate runs, with its version, the hash of the
   * ticket text it was made from and its first events, all in ONE transaction. An id that already exists is returned
   * unchanged and nothing is written, so a retry after a crash is a no-op. Used by the reconciler (#36).
   */
  createVersion(input: { id: string; project: string; maxRuns: number; version: number; ticketHash: string; events: readonly { type: string; payload: unknown }[] }): Task {
    requireText("id", input.id);
    requireText("project", input.project);
    if (!Number.isInteger(input.version) || input.version < 2) throw new StoreError("INVALID_ARGUMENT", "version must be an integer of at least 2");
    if (!Number.isInteger(input.maxRuns) || input.maxRuns < 0) throw new StoreError("INVALID_ARGUMENT", "maxRuns must be a non-negative integer");
    const now = this.#now();
    return this.#tx(() => {
      if (this.#db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(input.id)) return this.#requireTask(input.id);
      this.#db
        .prepare("INSERT INTO tasks (id, project, status, max_runs, version, ticket_hash, created_at, updated_at) VALUES (?, ?, 'INTAKE', ?, ?, ?, ?, ?)")
        .run(input.id, input.project, input.maxRuns, input.version, input.ticketHash, now, now);
      for (const e of input.events) {
        this.#db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, ?, ?, ?)").run(input.id, e.type, JSON.stringify(e.payload ?? null), now);
      }
      return this.#requireTask(input.id);
    });
  }

  #requireTask(id: string): Task {
    const t = this.getTask(id);
    if (!t) throw new StoreError("TASK_NOT_FOUND", `task ${id} not found`, { taskId: id });
    return t;
  }

  /**
   * Week 1 way to move a task: no table check, no event. engine/src/run/ still uses it until #27 rewires it to
   * `applyTransition` (engine/src/state/); a ratchet test (engine/test/ratchet/task-state-writes.test.ts) allows no new caller.
   */
  setTaskStatus(id: string, status: string): Task {
    requireText("status", status);
    return this.#tx(() => {
      const res = this.#db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(status, this.#now(), id);
      if (res.changes === 0) throw new StoreError("TASK_NOT_FOUND", `task ${id} not found`, { taskId: id });
      return this.#requireTask(id);
    });
  }

  /**
   * Write one state transition: state, stage, counters and its event in ONE transaction, only if the task still
   * matches `expected` (else STALE_TRANSITION, nothing written). Only engine/src/state/ calls this.
   * Kept next to `setTaskStatus` below, which stays for engine/src/run/ until #27 moves it to the state machine.
   */
  commitTransition(commit: TransitionCommit): Task {
    const at = this.#now();
    return this.#tx(() => {
      writeTransition(this.#db, commit, at);
      return this.#requireTask(commit.taskId);
    });
  }

  /** Atomic increment of the attempts or infra counter. `runs` is only moved by reserveRun. */
  incrementCounter(id: string, counter: "attempts" | "infra"): Task {
    if (counter !== "attempts" && counter !== "infra") {
      throw new StoreError("INVALID_ARGUMENT", `unknown counter ${String(counter)}`);
    }
    return this.#tx(() => {
      const res = this.#db
        .prepare(`UPDATE tasks SET ${counter} = ${counter} + 1, updated_at = ? WHERE id = ?`)
        .run(this.#now(), id);
      if (res.changes === 0) throw new StoreError("TASK_NOT_FOUND", `task ${id} not found`, { taskId: id });
      return this.#requireTask(id);
    });
  }

  // runs

  /**
   * Reserve a run before spawning. One INSERT ... SELECT checks runs < max_runs
   * and allocates the next seq under SQLite's write lock, so concurrent callers
   * (any process) can never exceed max_runs. Throws MAX_RUNS_EXCEEDED.
   */
  reserveRun(taskId: string, role: string): Run {
    requireText("role", role);
    return this.#call(() => {
      const res = this.#db
        .prepare(
          `INSERT INTO runs (task_id, seq, role, reserved_at)
           SELECT t.id, (SELECT count(*) FROM runs r WHERE r.task_id = t.id) + 1, ?, ?
           FROM tasks t
           WHERE t.id = ? AND (SELECT count(*) FROM runs r WHERE r.task_id = t.id) < t.max_runs`,
        )
        .run(role, this.#now(), taskId);
      if (res.changes === 0) {
        const t = this.#requireTask(taskId);
        throw new StoreError("MAX_RUNS_EXCEEDED", `task ${taskId} already has ${t.runs} of ${t.maxRuns} runs`, {
          taskId,
          runs: t.runs,
          maxRuns: t.maxRuns,
        });
      }
      return this.#requireRun(Number(res.lastInsertRowid));
    });
  }

  /** Reserve a run only if `gate` (read-only, runs under the write lock) returns the reservation event; undefined when it refuses. */
  reserveRunGated(taskId: string, role: string, gate: () => { type: string; payload: unknown } | undefined): Run | undefined {
    requireText("role", role);
    return this.#tx(() => {
      const event = gate();
      if (event === undefined) return undefined;
      const run = this.reserveRun(taskId, role);
      this.appendEvent({ taskId, runId: run.id, type: event.type, payload: event.payload });
      return run;
    });
  }

  /** Spent or reserved over a span (store/spend.ts). */
  spendWithin(scope: SpendScope): SpendTotal {
    return this.#call(() => spendWithin(this.#db, scope));
  }

  /** Runs of the project reserved before `beforeIso` that never ended (store/spend.ts). */
  openRunsBefore(project: string, beforeIso: string, limit: number): { ids: number[]; count: number } {
    return this.#call(() => openRunsBefore(this.#db, project, beforeIso, limit));
  }

  /** The amount reserved for a run when it was admitted, or undefined. */
  reservedUsd(runId: number): number | undefined {
    return this.#call(() => reservedUsdOfRun(this.#db, runId));
  }

  #requireRun(id: number): Run {
    const r = this.getRun(id);
    if (!r) throw new StoreError("RUN_NOT_FOUND", `run ${id} not found`, { runId: id });
    return r;
  }

  getRun(id: number): Run | undefined {
    return this.#call(() => {
      const r = this.#db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
      return r ? toRun(r) : undefined;
    });
  }

  listRuns(taskId: string): Run[] {
    return this.#call(() => (this.#db.prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY seq").all(taskId) as Row[]).map(toRun));
  }

  /** Runs that were reserved and not finished, oldest first. Recovery after an engine crash starts here. */
  listOpenRuns(): Run[] {
    return this.#call(() => (this.#db.prepare("SELECT * FROM runs WHERE ended_at IS NULL ORDER BY id").all() as Row[]).map(toRun));
  }

  finishRun(runId: number, outcome: string): Run {
    requireText("outcome", outcome);
    return this.#tx(() => {
      const res = this.#db.prepare("UPDATE runs SET ended_at = ?, outcome = ? WHERE id = ? AND ended_at IS NULL").run(this.#now(), outcome, runId);
      if (res.changes === 0) {
        this.#requireRun(runId);
        throw new StoreError("INVALID_ARGUMENT", `run ${runId} is already finished`, { runId });
      }
      return this.#requireRun(runId);
    });
  }

  // events (append-only)

  appendEvent(input: { taskId: string; runId?: number; type: string; payload?: unknown }): StoreEvent {
    requireText("type", input.type);
    const payload = JSON.stringify(input.payload ?? null);
    return this.#call(() => {
      const at = this.#now();
      const res = this.#db
        .prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, ?, ?, ?, ?)")
        .run(input.taskId, input.runId ?? null, input.type, payload, at);
      return { seq: Number(res.lastInsertRowid), taskId: input.taskId, runId: input.runId ?? null, type: input.type, payload: JSON.parse(payload), at };
    });
  }

  listEvents(taskId: string, afterSeq = 0): StoreEvent[] {
    return this.#call(() =>
      (this.#db.prepare("SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq").all(taskId, afterSeq) as Row[]).map((r) => ({
        seq: r.seq as number,
        taskId: r.task_id as string,
        runId: (r.run_id as number | null) ?? null,
        type: r.type as string,
        payload: JSON.parse(r.payload as string),
        at: r.at as string,
      })),
    );
  }

  /**
   * Events of one project of the given types, NEWEST first, at most `limit` (required, 1..MAX_PROJECT_EVENTS) and at most MAX_EVENT_TYPES
   * types. A caller that gets exactly `limit` rows may have missed older ones and must say so (the circuit breaker does).
   */
  listProjectEvents(project: string, types: readonly string[], limit: number): StoreEvent[] {
    requireText("project", project);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROJECT_EVENTS) throw new StoreError("INVALID_ARGUMENT", `limit must be an integer between 1 and ${MAX_PROJECT_EVENTS}`);
    if (types.length > MAX_EVENT_TYPES) throw new StoreError("INVALID_ARGUMENT", `at most ${MAX_EVENT_TYPES} event types`);
    if (types.some((t) => typeof t !== "string")) throw new StoreError("INVALID_ARGUMENT", "event types must be strings");
    if (types.length === 0) return [];
    const marks = types.map(() => "?").join(",");
    return this.#call(() =>
      (this.#db.prepare(`SELECT e.* FROM events e JOIN tasks t ON t.id = e.task_id WHERE t.project = ? AND e.type IN (${marks}) ORDER BY e.seq DESC LIMIT ?`).all(project, ...types, limit) as Row[]).map((r) => ({
        seq: r.seq as number,
        taskId: r.task_id as string,
        runId: (r.run_id as number | null) ?? null,
        type: r.type as string,
        payload: JSON.parse(r.payload as string),
        at: r.at as string,
      })),
    );
  }

  // handoff index (content lives in the dossier)

  recordHandoff(input: { taskId: string; number: number; runId: number; path: string; checksum: string }): HandoffRecord {
    requireText("path", input.path);
    requireText("checksum", input.checksum);
    const at = this.#now();
    return this.#call(() => {
      if (this.#db.prepare("SELECT 1 FROM handoffs WHERE task_id = ? AND number = ?").get(input.taskId, input.number)) {
        throw new StoreError("HANDOFF_EXISTS", `handoff ${input.number} of task ${input.taskId} already recorded`, {
          taskId: input.taskId,
          number: input.number,
        });
      }
      this.#db
        .prepare("INSERT INTO handoffs (task_id, number, run_id, path, checksum, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(input.taskId, input.number, input.runId, input.path, input.checksum, at);
      return { ...input, at };
    });
  }

  listHandoffs(taskId: string): HandoffRecord[] {
    return this.#call(() =>
      (this.#db.prepare("SELECT * FROM handoffs WHERE task_id = ? ORDER BY number").all(taskId) as Row[]).map((r) => ({
        taskId: r.task_id as string,
        number: r.number as number,
        runId: r.run_id as number,
        path: r.path as string,
        checksum: r.checksum as string,
        at: r.at as string,
      })),
    );
  }

  // push state (H7), keyed by (project, ref)

  getPushState(project: string, ref: string): PushState {
    return this.#call(() => toPush(project, ref, this.#db.prepare("SELECT * FROM push_state WHERE project = ? AND ref = ?").get(project, ref) as Row | undefined));
  }

  /**
   * Record the sha about to be pushed. Retrying the same sha is idempotent. A
   * different sha while one is pending throws PUSH_PENDING and changes nothing:
   * the older pending value may already be on the remote, so the caller must
   * reconcilePush (using the remote head) first. Returns the state; use
   * lastPushedSha (null means an empty lease) for --force-with-lease.
   */
  beginPush(project: string, ref: string, sha: string): PushState {
    requireText("project", project);
    requireText("ref", ref);
    requireText("sha", sha);
    return this.#tx(() => {
      const cur = this.getPushState(project, ref);
      if (cur.pendingPushSha !== null && cur.pendingPushSha !== sha) {
        throw new StoreError("PUSH_PENDING", `ref ${ref} still has pending push ${cur.pendingPushSha}; reconcile before pushing ${sha}`, {
          project,
          ref,
          pendingPushSha: cur.pendingPushSha,
          lastPushedSha: cur.lastPushedSha,
          requestedSha: sha,
        });
      }
      this.#upsertPush(project, ref, sha, cur.lastPushedSha);
      return this.getPushState(project, ref);
    });
  }

  /** The push landed: last_pushed_sha = pending_push_sha, pending cleared. */
  promotePush(project: string, ref: string): PushState {
    return this.#tx(() => {
      const cur = this.getPushState(project, ref);
      if (cur.pendingPushSha === null) {
        throw new StoreError("NO_PENDING_PUSH", `ref ${ref} has no pending push`, { project, ref });
      }
      this.#upsertPush(project, ref, null, cur.pendingPushSha);
      return this.getPushState(project, ref);
    });
  }

  /**
   * H7 recovery, given the remote head of the ref (null if absent). Only
   * "promoted" and "cleared" change state; "foreign" and "missing" leave
   * pending untouched until the caller decides and calls adoptRemote.
   * - remote == pending: promote.
   * - remote null while last_pushed is set: "missing" (e.g. the head branch
   *   was deleted after a merge), with or without a pending value.
   * - remote == last_pushed (or both absent) with a pending value: the push
   *   never landed, clear pending. Without pending: "clean".
   * - anything else: "foreign" (someone else pushed).
   */
  reconcilePush(project: string, ref: string, remoteHead: string | null): { outcome: ReconcileOutcome; state: PushState } {
    return this.#tx(() => {
      const cur = this.getPushState(project, ref);
      if (cur.pendingPushSha !== null && remoteHead === cur.pendingPushSha) {
        this.#upsertPush(project, ref, null, cur.pendingPushSha);
        return { outcome: "promoted", state: this.getPushState(project, ref) };
      }
      if (remoteHead === null && cur.lastPushedSha !== null) return { outcome: "missing", state: cur };
      if (remoteHead !== cur.lastPushedSha) return { outcome: "foreign", state: cur };
      if (cur.pendingPushSha === null) return { outcome: "clean", state: cur };
      this.#upsertPush(project, ref, null, cur.lastPushedSha);
      return { outcome: "cleared", state: this.getPushState(project, ref) };
    });
  }

  /**
   * Explicit decision, never automatic: accept the remote head the caller saw
   * as last_pushed_sha and clear pending, in one transaction. Use it for
   * "resume" after a person's push (spec 4.2) and after "missing" (pass null:
   * the next push then uses the empty lease).
   */
  adoptRemote(project: string, ref: string, remoteHead: string | null): PushState {
    requireText("project", project);
    requireText("ref", ref);
    if (remoteHead !== null) requireText("remoteHead", remoteHead);
    return this.#tx(() => {
      this.#upsertPush(project, ref, null, remoteHead);
      return this.getPushState(project, ref);
    });
  }

  #upsertPush(project: string, ref: string, pending: string | null, last: string | null): void {
    this.#db
      .prepare(
        `INSERT INTO push_state (project, ref, pending_push_sha, last_pushed_sha, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project, ref) DO UPDATE SET pending_push_sha = excluded.pending_push_sha,
           last_pushed_sha = excluded.last_pushed_sha, updated_at = excluded.updated_at`,
      )
      .run(project, ref, pending, last, this.#now());
  }

  // per-task lock

  /** Throws LOCK_HELD if a live holder has it. A dead or expired holder is taken over. */
  acquireTaskLock(taskId: string): TaskLock {
    requireText("taskId", taskId);
    const now = this.#clock();
    return this.#call(() => acquireLock(this.#db, taskId, now.toISOString(), new Date(now.getTime() + this.#lockTtlMs).toISOString()));
  }

  renewTaskLock(lock: TaskLock): TaskLock {
    const now = this.#clock();
    return this.#call(() => renewLock(this.#db, lock, new Date(now.getTime() + this.#lockTtlMs).toISOString()));
  }

  releaseTaskLock(lock: TaskLock): boolean {
    return this.#call(() => releaseLock(this.#db, lock));
  }

  /**
   * Run fn holding the lock. The lease is renewed every ttl/3 while fn runs. If
   * a renew finds the lock taken over, `signal` aborts (reason is the
   * LOCK_LOST StoreError) so fn can stop; the call then rejects with LOCK_LOST.
   */
  async withTaskLock<T>(taskId: string, fn: (lock: TaskLock, signal: AbortSignal) => Promise<T> | T): Promise<T> {
    let lock = this.acquireTaskLock(taskId);
    const ctl = new AbortController();
    const timer = setInterval(() => {
      try {
        lock = this.renewTaskLock(lock);
      } catch (err) {
        // Transient BUSY: try again next tick. Only a lost lock aborts.
        if (err instanceof StoreError && err.code === "LOCK_LOST") ctl.abort(err);
      }
    }, Math.max(10, Math.floor(this.#lockTtlMs / 3)));
    try {
      const out = await fn(lock, ctl.signal);
      this.#call(() => assertLockHeld(this.#db, lock));
      return out;
    } finally {
      clearInterval(timer);
      this.releaseTaskLock(lock);
    }
  }

  /**
   * Run `fn` in one IMMEDIATE transaction (joined when one is open) with the raw handle and the store's clock. For the
   * modules next to the store (lease, quarantine) that keep their SQL in their own files; not for callers outside store/.
   */
  transaction<T>(fn: (db: DatabaseSync, now: string) => T): T {
    return this.#tx(() => fn(this.#db, this.#now()));
  }
}
