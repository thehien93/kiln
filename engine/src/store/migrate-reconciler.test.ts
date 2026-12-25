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

test("a migration that dies halfway leaves the database at the old version without its tables; the next open finishes it", () => {
  const path = join(dir, "crash.sqlite");
  Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 4) }).close();
  // Migration 6 creates revert_pending; later migrations (7: #168) are not part of what this test is about.
  const last = MIGRATIONS[5];
  assert.ok(last);
  const broken = [...MIGRATIONS.slice(0, 5), { version: last.version, sql: `${last.sql}\nINSERT INTO no_such_table VALUES (1);` }];
  assert.throws(() => Store.open(path, { clock, migrations: broken }), (e) => (e as { code?: string }).code === "MIGRATION_FAILED");
  assert.equal(version(path), 5, "the failed migration is rolled back as a whole");
  assert.ok(!tables(path).includes("revert_pending"));
  Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 6) }).close();
  assert.equal(version(path), 6);
  assert.ok(tables(path).includes("revert_pending"));
});
