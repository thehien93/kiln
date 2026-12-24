import assert from "node:assert/strict";
import { test } from "node:test";
import { Store, markQuarantineCleared } from "../store/index.ts";
import { manualClock, tempDb } from "../scheduler/testkit.ts";
import { sqliteQuarantine } from "./quarantine-sql.ts";

const q = { slotId: "slot-3", taskId: "p#1", leftover: ["network x"], error: "busy", at: "2026-12-01T00:00:00.000Z", reportedAt: null, clearedAt: null, retriedAt: null };

test("the quarantine list and its state come from SQLite: a second connection (a restart) sees them", () => {
  const db = tempDb("quarantine");
  const a = Store.open(db.path, { clock: manualClock().now });
  const qa = sqliteQuarantine(a, "p");
  qa.add(q);
  qa.markReported("slot-3", "2026-12-01T00:01:00.000Z");
  a.close();
  const b = Store.open(db.path, { clock: manualClock().now });
  const qb = sqliteQuarantine(b, "p");
  assert.deepEqual(qb.list(), [{ ...q, reportedAt: "2026-12-01T00:01:00.000Z" }]);
  markQuarantineCleared(b, "p", "slot-3", "2026-12-01T00:02:00.000Z");
  qb.noteRetry("slot-3", "2026-12-01T00:03:00.000Z", "still busy");
  const row = qb.list()[0]!;
  assert.deepEqual([row.clearedAt, row.retriedAt], ["2026-12-01T00:02:00.000Z", "2026-12-01T00:03:00.000Z"]);
  assert.deepEqual(sqliteQuarantine(b, "other").list(), [], "another project's list is not this one's");
  qb.remove("slot-3");
  assert.deepEqual(qb.list(), []);
  b.close();
  db.cleanup();
});

test("an add for a slot without a task keeps taskId null", () => {
  const db = tempDb("quarantine2");
  const s = Store.open(db.path, { clock: manualClock().now });
  const qs = sqliteQuarantine(s, "p");
  qs.add({ ...q, taskId: null });
  assert.equal(qs.list()[0]!.taskId, null);
  s.close();
  db.cleanup();
});
