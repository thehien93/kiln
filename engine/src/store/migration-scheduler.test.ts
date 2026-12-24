import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { MIGRATIONS, Store, StoreError } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-migrate-sched-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const clock = () => new Date(Date.UTC(2026, 0, 1));
let n = 0;
const fresh = (): string => join(dir, `m-${n++}.sqlite`);

const columns = (path: string): string[] => {
  const raw = new DatabaseSync(path);
  const cols = (raw.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
  raw.close();
  return cols;
};
const version = (path: string): number => {
  const raw = new DatabaseSync(path);
  const v = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  raw.close();
  return v;
};
const hasTable = (path: string, name: string): boolean => {
  const raw = new DatabaseSync(path);
  const row = raw.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  raw.close();
  return row !== undefined;
};

/** A database as released: version 1 (week 1) or version 2, with rows. The schema is the real old one, not a copy. */
function oldDatabase(path: string, upTo: number): void {
  const s = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, upTo) });
  for (const id of ["A", "B"]) s.createTask({ id, project: "p", maxRuns: 4 });
  s.appendEvent({ taskId: "A", type: "note", payload: { x: 1 } });
  s.close();
}

function assertMigrated(path: string): void {
  const cols = columns(path);
  for (const c of ["fence", "priority", "not_before"]) assert.ok(cols.includes(c), `column ${c}`);
  assert.ok(hasTable(path, "slot_quarantine"));
  const s = Store.open(path, { clock });
  const a = s.getTask("A")!;
  assert.deepEqual([a.maxRuns, a.runs, a.fence, a.priority, a.notBefore, s.getTask("B")!.fence], [4, 0, 0, 0, null, 0], "old rows keep their data and get the defaults");
  assert.equal(s.listEvents("A").length, 1);
  s.close();
}

test("migrations 3 and 4 on a week 1 database (version 1) keep every row", () => {
  const path = fresh();
  oldDatabase(path, 1);
  assert.equal(version(path), 1);
  Store.open(path, { clock }).close();
  assert.equal(version(path), MIGRATIONS.length);
  assertMigrated(path);
});

test("migrations 3 and 4 on a version 2 database keep every row", () => {
  const path = fresh();
  oldDatabase(path, 2);
  assert.equal(version(path), 2);
  Store.open(path, { clock }).close();
  assert.equal(version(path), MIGRATIONS.length);
  assertMigrated(path);
});

test("opening twice changes nothing: the second run applies no migration and loses nothing", () => {
  const path = fresh();
  oldDatabase(path, 2);
  Store.open(path, { clock }).close();
  const first = [version(path), columns(path).join(",")];
  Store.open(path, { clock }).close();
  Store.open(path, { clock }).close();
  assert.deepEqual([version(path), columns(path).join(",")], first);
  assertMigrated(path);
});

test("a crash halfway through migration 4 rolls it back whole; migration 3 stays; a later open completes it", () => {
  const path = fresh();
  oldDatabase(path, 2);
  const half = [...MIGRATIONS.slice(0, 3), { version: 4, sql: "ALTER TABLE tasks ADD COLUMN not_before TEXT; CREATE TABLE slot_quarantine (a TEXT); SELECT * FROM no_such_table;" }];
  assert.throws(() => Store.open(path, { clock, migrations: half }), (e) => e instanceof StoreError && e.code === "MIGRATION_FAILED");
  assert.equal(version(path), 3);
  assert.ok(columns(path).includes("fence") && !columns(path).includes("not_before"), "the half-applied column is gone");
  assert.equal(hasTable(path, "slot_quarantine"), false, "the half-created table is gone");
  Store.open(path, { clock }).close();
  assert.equal(version(path), MIGRATIONS.length);
  assertMigrated(path);
});
