import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Store } from "../store/index.ts";
import { manualClock, tempDb } from "../scheduler/testkit.ts";

const child = join(dirname(fileURLToPath(import.meta.url)), "driver-child.ts");

function run(db: string, home: string, shared: string): { go: () => void; out: Promise<{ code: number | null; results: string[] }> } {
  const p = spawn(process.execPath, [child, db, home, shared], { stdio: ["pipe", "pipe", "inherit"], env: {} });
  let buf = "";
  const ready = new Promise<void>((res) => p.stdout.on("data", (d: Buffer) => { buf += d.toString(); if (buf.includes("ready\n")) res(); }));
  const out = new Promise<{ code: number | null; results: string[] }>((res, rej) => {
    p.on("error", rej);
    p.on("close", (code) => {
      const line = buf.split("\n").find((l) => l.startsWith("{"));
      res({ code, results: line === undefined ? ["the child printed no result"] : (JSON.parse(line) as { results: string[] }).results });
    });
  });
  return { go: () => { void ready.then(() => p.stdin.write("go\n")); }, out };
}

test("two intake passes at once from two real processes: one paid call, one task, one comment", async () => {
  const db = tempDb("intake-proc");
  const home = mkdtempSync(join(tmpdir(), "kiln-intake-proc-home-"));
  const shared = mkdtempSync(join(tmpdir(), "kiln-intake-proc-shared-"));
  const a = run(db.path, home, shared);
  const b = run(db.path, home, shared);
  a.go();
  b.go();
  const outs = await Promise.all([a.out, b.out]);
  assert.deepEqual(outs.map((o) => o.code), [0, 0], "both processes ended cleanly");
  const calls = readFileSync(join(shared, "calls.log"), "utf8").trim().split("\n");
  assert.equal(calls.length, 1, "exact log: one paid call in all");
  assert.equal(readFileSync(join(shared, "comments.log"), "utf8").split("--\n").filter(Boolean).length, 1, "one comment");
  const s = Store.open(db.path, { clock: manualClock().now });
  assert.equal(s.getTask("site#42")?.status, "NEEDS_CLARIFICATION");
  assert.equal(s.listRuns("site#42").length, 1);
  assert.equal(s.listEvents("site#42").filter((e) => e.type === "task.transition").length, 1);
  const results = outs.flatMap((o) => o.results).sort();
  assert.ok(
    JSON.stringify(results) === JSON.stringify(["needs-clarification", "skipped:busy"]) || JSON.stringify(results) === JSON.stringify(["needs-clarification", "skipped:not-in-intake"]),
    JSON.stringify(results),
  );
  s.close();
  db.cleanup();
});
