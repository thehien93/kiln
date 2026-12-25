import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MIGRATIONS, Store, saveQuarantine } from "../store/index.ts";
import { runCli } from "./commands.ts";

const NOW = new Date("2026-12-25T10:00:00Z");
async function cli(home: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...args, "--home", home], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, { env: {}, cwd: home, clock: () => NOW });
  return { code, out: out.join(""), err: err.join("") };
}
const version = (path: string): number => { const db = new DatabaseSync(path, { readOnly: true }); try { return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version; } finally { db.close(); } };

test("listing slots and showing the breaker never change the database: an older one is not migrated, a newer or a missing one is refused untouched", async () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-ro-"));
  const path = join(home, "kiln.sqlite");
  const older = Store.open(path, { clock: () => NOW, migrations: MIGRATIONS.slice(0, 5) });
  older.createTask({ id: "p#1", project: "p", maxRuns: 1 });
  older.close();
  assert.equal(version(path), 5);
  const bytes = readFileSync(path);
  for (const args of [["slots"], ["slots", "--project", "p"], ["breaker", "--project", "p"]]) {
    const r = await cli(home, ...args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
  }
  assert.equal(version(path), 5, "not migrated");
  assert.ok(readFileSync(path).equals(bytes), "not one byte of the file changed");

  const newer = join(mkdtempSync(join(tmpdir(), "kiln-ro-")), "kiln.sqlite");
  copyFileSync(path, newer);
  const raw = new DatabaseSync(newer);
  raw.exec("PRAGMA user_version = 999");
  raw.close();
  const before = readFileSync(newer);
  for (const args of [["slots"], ["breaker", "--project", "p"]]) {
    const r = await cli(join(newer, ".."), ...args);
    assert.equal(r.code, 1);
    assert.match(r.err, /newer than this build/);
  }
  assert.ok(readFileSync(newer).equals(before));

  const empty = mkdtempSync(join(tmpdir(), "kiln-ro-"));
  for (const args of [["slots"], ["breaker", "--project", "p"]]) assert.equal((await cli(empty, ...args)).code, 1);
  assert.ok(!existsSync(join(empty, "kiln.sqlite")), "no database was created");
  assert.ok(statSync(path).size > 0);
});

test("a current database still lists what is in quarantine through the read-only path", async () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-ro-"));
  const s = Store.open(join(home, "kiln.sqlite"), { clock: () => NOW });
  saveQuarantine(s, { projectId: "p", slotId: "s2", slotIndex: 2, taskId: "p#1", leftover: ["container x"], error: "rm failed", at: "2026-12-25T08:00:00Z" });
  s.close();
  const r = await cli(home, "slots");
  assert.match(r.out, /p s2 .*rm failed.*container x/);
});
