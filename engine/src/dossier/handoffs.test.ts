import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { listHandoffNumbers, readAllHandoffs, readJournal, storeHandoff, healJournal, MAX_INVALID_RAW_BYTES } from "./index.ts";
import { handoff, makeDossier } from "./fixtures.ts";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));

function runChild(args: string[]): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [CHILD, ...args], { env: {}, stdio: "inherit" });
    c.on("error", reject);
    c.on("exit", resolve);
  });
}

test("handoffs get consecutive numbers and are never overwritten", () => {
  const { dossier: d } = makeDossier();
  const a = storeHandoff(d, JSON.stringify(handoff("r-1", { stage: "plan" })), { runId: "r-1" });
  const b = storeHandoff(d, JSON.stringify(handoff("r-2")), { runId: "r-2" });
  assert.ok(a.valid && b.valid);
  assert.deepEqual([a.number, b.number], [1, 2]);
  assert.equal(a.path, "handoffs/001-plan.json");
  assert.equal(b.path, "handoffs/002-implement.json");
  const before = readFileSync(join(d.root, a.path), "utf8");
  // A file already sitting on the next number (another process, or a crash) is skipped, not replaced.
  writeFileSync(join(d.root, "handoffs", "003-implement.json"), "occupied");
  const c = storeHandoff(d, JSON.stringify(handoff("r-3")), { runId: "r-3" });
  assert.ok(c.valid);
  assert.equal(c.number, 4);
  assert.equal(readFileSync(join(d.root, "handoffs", "003-implement.json"), "utf8"), "occupied");
  assert.equal(readFileSync(join(d.root, a.path), "utf8"), before);
});

test("two real processes writing different stages never share a number", async () => {
  const { home, dossier: d } = makeDossier();
  const codes = await Promise.all([runChild(["append", home, "12", "pa", "plan"]), runChild(["append", home, "12", "pb", "implement"])]);
  assert.deepEqual(codes, [0, 0]);
  const numbers = listHandoffNumbers(d).map((h) => h.number);
  assert.deepEqual(numbers, Array.from({ length: 24 }, (_, i) => i + 1));
  const runs = readAllHandoffs(d).map((h) => h.handoff.run_id);
  assert.equal(new Set(runs).size, 24, "every handoff survived");
  assert.equal(readJournal(d).entries.filter((e) => e.kind === "handoff").length, 24);
});

test("a handoff that fails the schema is stored as invalid evidence, not as a handoff", () => {
  const { dossier: d } = makeDossier();
  const bad = JSON.stringify({ ...handoff("r-1"), status: "great" });
  const r = storeHandoff(d, bad, { runId: "r-1" });
  assert.equal(r.valid, false);
  assert.deepEqual(listHandoffNumbers(d), []);
  assert.equal(readJournal(d).entries.length, 0);
  assert.ok(!r.valid);
  const rec = JSON.parse(readFileSync(join(d.root, r.evidencePath!), "utf8"));
  assert.equal(rec.kiln_invalid_handoff, true);
  assert.equal(rec.raw_text, bad);
  assert.equal(r.evidencePath, "evidence/run-r-1/invalid-handoff-001.json");
  const again = storeHandoff(d, "not json at all", { runId: "r-1" });
  assert.ok(!again.valid && again.evidencePath?.endsWith("invalid-handoff-002.json") === true);
});

test("handoffs for another task or another run are invalid", () => {
  const { dossier: d } = makeDossier();
  assert.equal(storeHandoff(d, JSON.stringify(handoff("r-9")), { runId: "r-1" }).valid, false);
  assert.equal(storeHandoff(d, JSON.stringify(handoff("r-1", { task_id: "other#1" })), { runId: "r-1" }).valid, false);
  assert.deepEqual(listHandoffNumbers(d), []);
});

test("raw text of an invalid handoff is size-limited and still identifiable", () => {
  const { dossier: d } = makeDossier();
  const huge = `{"x":"${"a".repeat(MAX_INVALID_RAW_BYTES * 4)}"}`;
  const r = storeHandoff(d, huge, { runId: "r-1" });
  assert.ok(!r.valid);
  const rec = JSON.parse(readFileSync(join(d.root, r.evidencePath!), "utf8"));
  assert.equal(rec.truncated, true);
  assert.equal(rec.raw_bytes, huge.length);
  assert.ok(rec.raw_text.length <= MAX_INVALID_RAW_BYTES);
  assert.equal(rec.raw_sha256.length, 64);
});

test("an engine-built crash handoff (partial) is stored like any other valid handoff", () => {
  const { dossier: d } = makeDossier();
  const crash = handoff("r-1", { summary: "run bi ngat: timeout", completed_steps: [], decisions: [], dead_ends: [], notes: [] });
  const r = storeHandoff(d, JSON.stringify(crash), { runId: "r-1" });
  assert.ok(r.valid);
  assert.equal(r.handoff.status, "partial");
});

test("journal collects decisions, dead ends and notes from every handoff", () => {
  const { dossier: d } = makeDossier();
  storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  storeHandoff(d, JSON.stringify(handoff("r-2", { notes: ["n2", "n3"], decisions: [] })), { runId: "r-2" });
  const kinds = readJournal(d).entries.map((e) => `${e.handoff}:${e.kind}`);
  assert.deepEqual(kinds, ["1:handoff", "1:decision", "1:dead_end", "1:note", "2:handoff", "2:dead_end", "2:note", "2:note"]);
  assert.equal(readdirSync(d.root).includes("journal.ndjson"), true);
});

test("journal survives a torn last line and heals a handoff whose journal lines were lost", () => {
  const { dossier: d } = makeDossier();
  storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  const j = join(d.root, "journal.ndjson");
  writeFileSync(j, `${readFileSync(j, "utf8")}{"kind":"note","handoff":9`); // torn append
  const torn = readJournal(d);
  assert.equal(torn.skippedLines, 1);
  // handoff 2 stored on disk but the engine died before its journal write
  writeFileSync(join(d.root, "handoffs", "002-implement.json"), JSON.stringify(handoff("r-2")));
  assert.equal(healJournal(d), 1);
  const after = readJournal(d);
  assert.ok(after.entries.some((e) => e.kind === "handoff" && e.handoff === 2));
  assert.equal(healJournal(d), 0, "healing twice adds nothing");
  assert.ok(existsSync(j));
});
