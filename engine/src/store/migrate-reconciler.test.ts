import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { MIGRATIONS, Store, addPendingRevert, addQuarantineRow, listPendingReverts, listQuarantineRows, markQuarantineReported } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-migrate-rec-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const clock = () => new Date(Date.UTC(2026, 0, 1));
const version = (path: string): number => {
  const raw = new DatabaseSync(path);
  const v = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  raw.close();
  return v;
};
const tables = (path: string): string[] => {
  const raw = new DatabaseSync(path);
  const t = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  raw.close();
  return t;
};

/** Tables and their columns, as one string: a migration that only adds a column still changes it. */
const shape = (path: string): string => {
  const raw = new DatabaseSync(path);
  const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const out = names.map((n) => `${n}:${(raw.prepare(`PRAGMA table_info(${n})`).all() as { name: string }[]).map((c) => c.name).join(",")}`).join(";");
  raw.close();
  return out;
};

for (const from of [1, 2, 4]) {
  test(`a version ${from} database migrates to ${MIGRATIONS.length}, twice, and the reconciler tables work`, () => {
    const path = join(dir, `from-${from}.sqlite`);
    const old = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, from) });
    old.createTask({ id: "p#1", project: "p", maxRuns: 3 });
    old.close();
    assert.equal(version(path), from);
    for (let i = 0; i < 2; i++) {
      const s = Store.open(path, { clock });
      assert.equal(s.getTask("p#1")?.project, "p", "the old row is still there");
      addPendingRevert(s, "p", "sha:" + "a".repeat(40));
      addQuarantineRow(s, "p", { slotId: "slot-1", taskId: null, leftover: [], error: "busy", at: "2026-01-01T00:00:00.000Z" });
      markQuarantineReported(s, "p", "slot-1", "2026-01-01T00:01:00.000Z");
      assert.equal(listPendingReverts(s, "p").length, 1, "the insert is idempotent");
      assert.equal(listQuarantineRows(s, "p")[0]?.reportedAt, "2026-01-01T00:01:00.000Z");
      s.close();
    }
    assert.equal(version(path), MIGRATIONS.length);
    assert.ok(tables(path).includes("revert_pending") && tables(path).includes("slot_quarantine_state"));
  });
}

/**
 * What each migration from 9 on must have done, by its exact version: a migration of rows has no table to show, so it names the rows.
 * `seed` runs on the database as it was before the migration. A migration with no entry here fails the test below, so none goes without one.
 */
const WITNESS: Record<number, { rowsOnly: boolean; seed?: (path: string) => void; witness: (path: string) => void }> = {
  9: {
    rowsOnly: true,
    seed: (path) => {
      const s = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 8) });
      for (const n of [1, 2, 3, 4, 5]) s.createTask({ id: `p#${n}`, project: "p", maxRuns: 3 });
      s.close();
      const raw = new DatabaseSync(path);
      for (const [n, status] of [[1, "MERGED"], [2, "LEARNING"], [3, "DONE"], [4, "RUNNING"], [5, "CANCELLED"]] as const) raw.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, `p#${n}`);
      raw.close();
    },
    witness: (path) => {
      const raw = new DatabaseSync(path);
      const rows = raw.prepare("SELECT task_id, payload FROM events WHERE type = 'ticket.phase' ORDER BY task_id").all() as { task_id: string; payload: string }[];
      raw.close();
      assert.deepEqual(rows.map((r) => r.task_id), ["p#1", "p#2", "p#3"], "a marker for each task merged before, none for a task that runs or was cancelled");
      for (const r of rows) assert.deepEqual(JSON.parse(r.payload), { phase: "done", migrated: true });
    },
  },
  10: {
    rowsOnly: false,
    seed: (path) => {
      const s = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 9) });
      s.createTask({ id: "p#1", project: "p", maxRuns: 3 });
      s.close();
    },
    witness: (path) => {
      const raw = new DatabaseSync(path);
      const rows = raw.prepare("SELECT name, since FROM metric_epoch").all() as { name: string; since: string }[];
      raw.close();
      assert.deepEqual(rows.map((r) => r.name), ["human_intervention"]);
      assert.ok(rows[0]!.since > "2020", "a store that had tasks counts from the upgrade, not from the beginning");
    },
  },
  11: {
    rowsOnly: false,
    seed: (path) => {
      const s = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 10) });
      s.close();
      const raw = new DatabaseSync(path);
      raw.prepare("INSERT INTO comment_intents (project, marker, at) VALUES ('p', '<!-- kiln:note a -->', '2026-01-01T00:00:00.000Z')").run();
      raw.close();
    },
    witness: (path) => {
      const raw = new DatabaseSync(path);
      const row = raw.prepare("SELECT at, comment_id FROM comment_intents WHERE marker = '<!-- kiln:note a -->'").get() as { at: string; comment_id: number | null };
      assert.deepEqual({ ...row }, { at: "2026-01-01T00:00:00.000Z", comment_id: null }, "the intent that existed keeps its time and has no comment id");
      assert.throws(() => raw.prepare("UPDATE comment_intents SET comment_id = 0").run(), "an id is positive");
      raw.close();
    },
  },
};

test("a store with no task when it gets the intervention epoch counts from the beginning", () => {
  const path = join(dir, "epoch-empty.sqlite");
  Store.open(path, { clock }).close();
  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT since FROM metric_epoch WHERE name = 'human_intervention'").get() as { since: string };
  raw.close();
  assert.equal(row.since, "1970-01-01T00:00:00.000Z");
});

test("EVERY migration that dies halfway leaves the database at the version before it, with none of its tables; the next open finishes it", () => {
  assert.ok(MIGRATIONS.length >= 7);
  for (const [i, m] of MIGRATIONS.entries()) {
    const path = join(dir, `crash-${m.version}.sqlite`);
    if (i > 0) Store.open(path, { clock, migrations: MIGRATIONS.slice(0, i) }).close();
    const w = WITNESS[m.version];
    if (m.version >= 9) assert.ok(w, `migration ${m.version}: has its own witness in WITNESS`);
    w?.seed?.(path);
    const before = i > 0 ? tables(path) : [];
    const beforeShape = i > 0 ? shape(path) : "";
    const broken = [...MIGRATIONS.slice(0, i), { version: m.version, sql: `${m.sql}\nINSERT INTO no_such_table VALUES (1);` }];
    assert.throws(() => Store.open(path, { clock, migrations: broken }), (e) => (e as { code?: string }).code === "MIGRATION_FAILED", `migration ${m.version}`);
    assert.equal(version(path), i, `migration ${m.version}: rolled back as a whole`);
    assert.deepEqual(tables(path).sort(), before.sort(), `migration ${m.version}: none of its tables is left`);
    Store.open(path, { clock, migrations: MIGRATIONS.slice(0, i + 1) }).close();
    assert.equal(version(path), m.version, `migration ${m.version}: the next open finishes it`);
    if (w?.rowsOnly === true) assert.equal(shape(path), beforeShape, `migration ${m.version}: it writes rows only, and says so`);
    else assert.notEqual(shape(path), beforeShape, `migration ${m.version}: its change is there`);
    w?.witness(path);
  }
});
