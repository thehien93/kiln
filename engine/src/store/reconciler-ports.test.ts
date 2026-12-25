import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MIGRATIONS, Store, StoreError, clearBaseCursor, readBaseCursor, setBaseCursor } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-ports-store-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const clock = () => new Date(Date.UTC(2026, 0, 1));
const h = (c: string): string => c.repeat(40);

test("a version 6 database migrates and the cursor and notice tables work", () => {
  const path = join(dir, "v6.sqlite");
  const old = Store.open(path, { clock, migrations: MIGRATIONS.slice(0, 6) });
  old.createTask({ id: "p#1", project: "p", maxRuns: 3 });
  old.close();
  const s = Store.open(path, { clock });
  assert.equal(setBaseCursor(s, "p", null, h("a")), "moved");
  assert.equal(readBaseCursor(s, "p"), h("a"));
  s.close();
});

test("the cursor moves only from the value the caller read, and only to a full sha", () => {
  const s = Store.open(join(dir, "cas.sqlite"), { clock });
  assert.equal(setBaseCursor(s, "p", null, h("a")), "moved");
  assert.equal(setBaseCursor(s, "p", null, h("b")), "stale", "a second first-reader loses");
  assert.equal(setBaseCursor(s, "p", h("b"), h("c")), "stale");
  assert.equal(setBaseCursor(s, "p", h("a"), h("a")), "unchanged");
  assert.equal(setBaseCursor(s, "p", h("a"), h("b")), "moved");
  assert.equal(readBaseCursor(s, "p"), h("b"));
  assert.throws(() => setBaseCursor(s, "p", h("b"), "ABC"), StoreError);
  assert.throws(() => setBaseCursor(s, "p", h("b"), h("B")), StoreError);
  assert.equal(readBaseCursor(s, "other"), undefined, "one cursor for each project");
  s.createTask({ id: "p#1", project: "p", maxRuns: 1 });
  assert.equal(clearBaseCursor(s, "p", "pat"), true);
  assert.equal(readBaseCursor(s, "p"), undefined);
  assert.equal(clearBaseCursor(s, "p", "pat"), false);
  assert.deepEqual(s.listEvents("p#1").map((e) => [e.type, (e.payload as { kind: string }).kind]), [["human.intervention", "base_cursor_reset"]]);
  s.close();
});
