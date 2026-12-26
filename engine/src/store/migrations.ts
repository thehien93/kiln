import type { DatabaseSync } from "node:sqlite";
import { StoreError } from "./errors.ts";

export interface Migration {
  readonly version: number;
  readonly sql: string;
}

// Append only. Never edit a released migration: add the next version.
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE tasks (
  id         TEXT PRIMARY KEY,
  project    TEXT NOT NULL,
  status     TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  infra      INTEGER NOT NULL DEFAULT 0 CHECK (infra >= 0),
  max_runs   INTEGER NOT NULL CHECK (max_runs >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  seq         INTEGER NOT NULL CHECK (seq >= 1),
  role        TEXT NOT NULL,
  reserved_at TEXT NOT NULL,
  ended_at    TEXT,
  outcome     TEXT,
  UNIQUE (task_id, seq),
  UNIQUE (id, task_id)
) STRICT;

CREATE TABLE events (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  run_id  INTEGER REFERENCES runs(id),
  type    TEXT NOT NULL,
  payload TEXT NOT NULL,
  at      TEXT NOT NULL
) STRICT;
CREATE INDEX events_task ON events(task_id, seq);
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
-- INSERT OR REPLACE deletes the old row without firing DELETE triggers (unless
-- recursive_triggers is on), and ON CONFLICT DO UPDATE rewrites it. A BEFORE
-- INSERT trigger runs before conflict resolution, so it blocks both.
CREATE TRIGGER events_no_overwrite BEFORE INSERT ON events
  WHEN EXISTS (SELECT 1 FROM events WHERE seq = NEW.seq)
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

CREATE TABLE handoffs (
  task_id  TEXT NOT NULL REFERENCES tasks(id),
  number   INTEGER NOT NULL CHECK (number >= 1),
  run_id   INTEGER NOT NULL,
  path     TEXT NOT NULL,
  checksum TEXT NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (task_id, number),
  FOREIGN KEY (run_id, task_id) REFERENCES runs(id, task_id)
) STRICT;
CREATE TRIGGER handoffs_no_update BEFORE UPDATE ON handoffs
  BEGIN SELECT RAISE(ABORT, 'handoffs is append-only'); END;
CREATE TRIGGER handoffs_no_delete BEFORE DELETE ON handoffs
  BEGIN SELECT RAISE(ABORT, 'handoffs is append-only'); END;
-- Unique keys of handoffs: (task_id, number) and the implicit rowid.
CREATE TRIGGER handoffs_no_overwrite BEFORE INSERT ON handoffs
  WHEN EXISTS (SELECT 1 FROM handoffs WHERE (task_id = NEW.task_id AND number = NEW.number) OR rowid = NEW.rowid)
  BEGIN SELECT RAISE(ABORT, 'handoffs is append-only'); END;

CREATE TABLE push_state (
  project          TEXT NOT NULL,
  ref              TEXT NOT NULL,
  pending_push_sha TEXT,
  last_pushed_sha  TEXT,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (project, ref)
) STRICT;

CREATE TABLE locks (
  task_id    TEXT PRIMARY KEY,
  token      INTEGER NOT NULL,
  owner      TEXT,
  host       TEXT,
  pid        INTEGER,
  expires_at TEXT
) STRICT;
`,
  },
  {
    version: 2,
    // State machine columns (spec 4.2, 4.3). `version` is the task version (task_id@vN), not a row counter.
    // A week 1 row that is RUNNING gets stage `implement`, so decide() accepts it.
    sql: `
ALTER TABLE tasks ADD COLUMN stage TEXT CHECK (stage IS NULL OR stage IN ('plan', 'implement', 'rebase'));
ALTER TABLE tasks ADD COLUMN resume_stage TEXT CHECK (resume_stage IS NULL OR resume_stage IN ('plan', 'implement', 'rebase', 'verify'));
ALTER TABLE tasks ADD COLUMN merge_laps INTEGER NOT NULL DEFAULT 0 CHECK (merge_laps >= 0);
ALTER TABLE tasks ADD COLUMN lease_owner TEXT;
ALTER TABLE tasks ADD COLUMN lease_until TEXT;
ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE tasks ADD COLUMN ticket_hash TEXT;
ALTER TABLE tasks ADD COLUMN pr_number INTEGER CHECK (pr_number IS NULL OR pr_number >= 1);
UPDATE tasks SET stage = 'implement' WHERE status = 'RUNNING';
-- SQLite cannot add a CHECK to an existing column; these triggers refuse a status that is not a state of spec 4.2.
-- They look only at new writes, so a week 1 database keeps working (its rows are RUNNING, BLOCKED or AWAIT_HUMAN).
CREATE TRIGGER tasks_status_insert BEFORE INSERT ON tasks
  WHEN NEW.status NOT IN ('INTAKE', 'NEEDS_CLARIFICATION', 'QUEUED', 'PREPARING', 'RUNNING', 'VERIFYING', 'EVALUATING', 'PR_OPEN', 'AWAIT_HUMAN', 'MERGE_QUEUED', 'MERGED', 'LEARNING', 'DONE', 'BLOCKED', 'CANCELLED', 'REVERTED')
  BEGIN SELECT RAISE(ABORT, 'unknown task state'); END;
CREATE TRIGGER tasks_status_update BEFORE UPDATE OF status ON tasks
  WHEN NEW.status NOT IN ('INTAKE', 'NEEDS_CLARIFICATION', 'QUEUED', 'PREPARING', 'RUNNING', 'VERIFYING', 'EVALUATING', 'PR_OPEN', 'AWAIT_HUMAN', 'MERGE_QUEUED', 'MERGED', 'LEARNING', 'DONE', 'BLOCKED', 'CANCELLED', 'REVERTED')
  BEGIN SELECT RAISE(ABORT, 'unknown task state'); END;
`,
  },
  {
    version: 3,
    // Scheduler (spec 4.3). `fence` is the fencing token of the lease: it rises each time the lease changes hands or
    // is reaped, and every write of a worker is checked against it in the same transaction.
    sql: `
ALTER TABLE tasks ADD COLUMN fence INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0);
ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 4,
    // `not_before`: the task is not dispatched before this time (backoff after a crash, spec 4.3), so a restart keeps it.
    // `slot_quarantine`: slots that could not be removed; a restart must not hand their number to a task again (spec 7.4).
    sql: `
ALTER TABLE tasks ADD COLUMN not_before TEXT;
CREATE TABLE slot_quarantine (
  project_id TEXT NOT NULL,
  slot_id    TEXT NOT NULL,
  slot_index INTEGER NOT NULL CHECK (slot_index >= 0),
  task_id    TEXT NOT NULL,
  leftover   TEXT NOT NULL,
  error      TEXT NOT NULL,
  at         TEXT NOT NULL,
  PRIMARY KEY (project_id, slot_id)
) STRICT;
`,
  },
  {
    version: 5,
    // What the reconciler records about a quarantined slot: told, cleared by a person, retried (spec 7.4, #36).
    sql: `
CREATE TABLE slot_quarantine_state (
  project_id  TEXT NOT NULL,
  slot_id     TEXT NOT NULL,
  reported_at TEXT,
  cleared_at  TEXT,
  retried_at  TEXT,
  retry_error TEXT,
  PRIMARY KEY (project_id, slot_id)
) STRICT;
`,
  },
  {
    version: 6,
    // A revert the reconciler read from the base branch that names a merge not recorded yet (a person merged and it was
    // reverted inside one window). Kept until the merge is recorded, so the revert is not lost when the cursor moves on (#36).
    sql: `
CREATE TABLE revert_pending (
  project     TEXT NOT NULL,
  target      TEXT NOT NULL,
  seen_at     TEXT NOT NULL,
  reported_at TEXT,
  PRIMARY KEY (project, target)
) STRICT;
`,
  },
  {
    version: 7,
    // #168: where the reconciler has read the base branch to (one row per project, moved only by `setBaseCursor`), and what
    // it wants a person to see. A notice has no task, so it cannot be an `events` row; it is keyed, so a repeat only counts.
    sql: `
CREATE TABLE base_cursor (
  project    TEXT PRIMARY KEY,
  sha        TEXT NOT NULL CHECK (length(sha) = 40 AND sha NOT GLOB '*[^0-9a-f]*'),
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE human_notices (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  key     TEXT NOT NULL,
  kind    TEXT NOT NULL,
  task_id TEXT,
  text    TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  count   INTEGER NOT NULL CHECK (count >= 1),
  dropped INTEGER NOT NULL DEFAULT 0 CHECK (dropped >= 0),
  UNIQUE (project, key)
) STRICT;
CREATE INDEX human_notices_kind ON human_notices(project, kind, seq);
CREATE TABLE comment_intents (
  project TEXT NOT NULL,
  marker  TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (project, marker)
) STRICT;
`,
  },
  {
    version: 8,
    // What the engine process itself wants a person to see (a failed tick, a worker that threw, a slot, a stop of the dispatch).
    // `events` belongs to a task and cannot hold these. Written only by `recordEngineEvent`, which takes cleaned text (#155).
    sql: `
CREATE TABLE engine_events (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  kind    TEXT NOT NULL,
  task_id TEXT,
  text    TEXT NOT NULL,
  at      TEXT NOT NULL
) STRICT;
CREATE INDEX engine_events_project ON engine_events(project, seq);
`,
  },
  {
    version: 9,
    // #200: the ticket shows the phase of its task, written once per change and recorded as the event `ticket.phase`. A task that
    // was already merged when this ships has no marker, and its ticket is not the engine's to touch any more (a person may have
    // reopened it): it gets the marker `done` so that nothing is sent for it. A task that is alive gets its phase once, at the next tick.
    sql: `
INSERT INTO events (task_id, run_id, type, payload, at)
  SELECT id, NULL, 'ticket.phase', '{"phase":"done","migrated":true}', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM tasks WHERE status IN ('MERGED', 'LEARNING', 'DONE');
`,
  },
  {
    version: 10,
    // #201: every act of a person is a `human.intervention` with its kind from this version on. Before it only two commands wrote one, so a
    // report for a window that starts before this moment would count too few. The row says since when they are counted; a store that had
    // no task yet counts from the beginning. Read by the metrics (`loadWindow`), never written again.
    sql: `
CREATE TABLE metric_epoch (name TEXT PRIMARY KEY, since TEXT NOT NULL) STRICT;
INSERT INTO metric_epoch (name, since) VALUES ('human_intervention',
  CASE WHEN EXISTS (SELECT 1 FROM tasks) THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE '1970-01-01T00:00:00.000Z' END);
`,
  },
  {
    version: 11,
    // #213: the id of the comment the engine wrote (or found) for a marker. A marker with an id is certain: no list of comments is read for it again.
    sql: `
ALTER TABLE comment_intents ADD COLUMN comment_id INTEGER CHECK (comment_id IS NULL OR comment_id > 0);
`,
  },
];

export function latestVersion(migrations: readonly Migration[]): number {
  return migrations.reduce((max, m) => Math.max(max, m.version), 0);
}

function currentVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

function tooNew(found: number, supported: number): StoreError {
  return new StoreError(
    "SCHEMA_TOO_NEW",
    `database schema version ${found} is newer than this build supports (${supported}); upgrade kiln`,
    { found, supported },
  );
}

/**
 * Bring the database to the latest version. Each step runs in one IMMEDIATE
 * transaction that re-reads the version, so two processes opening a fresh file
 * together apply every step exactly once.
 */
export function migrate(db: DatabaseSync, migrations: readonly Migration[]): void {
  const latest = latestVersion(migrations);
  const found = currentVersion(db);
  if (found > latest) throw tooNew(found, latest);
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  sorted.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new StoreError("MIGRATION_FAILED", `migration versions must run 1..n without gaps, got ${m.version} at index ${i}`);
    }
  });
  for (const m of sorted) {
    if (m.version <= currentVersion(db)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = currentVersion(db);
      if (now > latest) throw tooNew(now, latest);
      if (m.version > now) {
        db.exec(m.sql);
        db.exec(`PRAGMA user_version = ${m.version}`);
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // the failed statement already ended the transaction
      }
      if (err instanceof StoreError) throw err;
      throw new StoreError("MIGRATION_FAILED", `migration ${m.version} failed: ${(err as Error).message}`, { version: m.version }, { cause: err });
    }
  }
}
