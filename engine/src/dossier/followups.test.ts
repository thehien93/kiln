import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DossierError, MAX_EVIDENCE_FILES_PER_RUN, MAX_INVALID_PER_RUN, healJournal, initDossier, listHandoffNumbers, readJournal, storeEvidence,
  snapshotDossier, storeHandoff, taskDirName, verifyDossier,
} from "./index.ts";
import { TASK_YAML, handoff, makeDossier } from "./fixtures.ts";

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof DossierError, String(err));
    return err.code;
  }
  return "none";
}

test("healJournal restores the lines after a marker that survived alone", () => {
  const { dossier: d } = makeDossier();
  storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  const j = join(d.root, "journal.ndjson");
  const marker = readFileSync(j, "utf8").split("\n")[0]!;
  writeFileSync(j, `${marker}\n`); // killed after the marker: decision, dead end and note are gone
  assert.equal(readJournal(d).entries.length, 1);
  assert.equal(healJournal(d), 1);
  assert.deepEqual(readJournal(d).entries.map((e) => e.kind), ["handoff", "decision", "dead_end", "note"]);
  assert.equal(healJournal(d), 0);
});

test("a number claimed by a crashed writer is skipped; numbers do not come from a count", () => {
  const { dossier: d } = makeDossier();
  storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  writeFileSync(join(d.root, "handoffs", "002.claim"), ""); // crash after the claim, before the handoff file
  const r = storeHandoff(d, JSON.stringify(handoff("r-2")), { runId: "r-2" });
  assert.ok(r.valid);
  assert.equal(r.number, 3, "one handoff file exists, so a count would give 2, which is claimed");
  assert.deepEqual(listHandoffNumbers(d).map((h) => h.number), [1, 3]);
});

test("readJournal lists an entry repeated by a retry once", () => {
  const { dossier: d } = makeDossier();
  storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  const j = join(d.root, "journal.ndjson");
  const text = readFileSync(j, "utf8");
  writeFileSync(j, text + text);
  assert.equal(readJournal(d).entries.length, 4);
});

test("a journal that is a symlink is refused, not read", () => {
  const { home, dossier: d } = makeDossier();
  writeFileSync(join(home, "other.ndjson"), '{"kind":"note","handoff":1,"run_id":"x","index":0,"text":"leak"}\n');
  symlinkSync(join(home, "other.ndjson"), join(d.root, "journal.ndjson"));
  assert.equal(code(() => readJournal(d)), "symlink");
});

test("invalid handoff records are limited per run and do not use up evidence slots", () => {
  const { dossier: d } = makeDossier();
  for (let i = 0; i < MAX_INVALID_PER_RUN + 5; i++) {
    const r = storeHandoff(d, "garbage", { runId: "r-1" });
    assert.equal(r.valid, false);
    assert.equal(!r.valid && r.evidencePath === null, i >= MAX_INVALID_PER_RUN, `attempt ${i}`);
  }
  for (let i = 0; i < MAX_EVIDENCE_FILES_PER_RUN; i++) storeEvidence(d, "r-1", `f${i}`, "x");
  assert.equal(code(() => storeEvidence(d, "r-1", "invalid-handoff-099.json", "x")), "bad_name");
});

test("a foreign file, directory or symlink in handoffs/ is an error, not skipped", () => {
  const makers = [
    (dir: string) => writeFileSync(join(dir, "notes.txt"), "x"),
    (dir: string) => mkdirSync(join(dir, "001-plan.json")),
    (dir: string) => symlinkSync("/etc/hostname", join(dir, "001-plan.json")),
  ];
  for (const make of makers) {
    const { dossier: d } = makeDossier();
    make(join(d.root, "handoffs"));
    assert.equal(code(() => listHandoffNumbers(d)), "corrupt");
    assert.equal(code(() => storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" })), "corrupt");
  }
});

test("a task id is limited by its encoded folder name, so every accepted id can be initialised", () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-dossier-"));
  // The schema refuses upper-case keys (it agrees with taskBranch), so the doubling of upper-case letters is checked on taskDirName alone.
  assert.equal(taskDirName(`p#${"A".repeat(98)}`).length, 199);
  assert.equal(code(() => taskDirName(`p#${"A".repeat(99)}`)), "bad_name");
  const ok = `p#${"a".repeat(98)}`;
  assert.equal(taskDirName(ok).length, 101);
  assert.equal(initDossier(home, "p", TASK_YAML.replace("wedding-invite#142", ok)).dossier.taskId, ok);
  assert.equal(code(() => taskDirName(`p#${"a".repeat(119)}`)), "bad_name");
});

const NOISE = [".DS_Store", ".localized", "Icon\r", "._001-plan.json", "._anything"];

test("Finder litter in the dossier folders is ignored by handoffs, evidence limits and the checksum", () => {
  const { dossier: d } = makeDossier();
  const before = snapshotDossier(d);
  for (const dir of ["", "handoffs", "evidence", "brief"]) for (const n of NOISE) writeFileSync(join(d.root, dir, n), "x");
  mkdirSync(join(d.root, "evidence", "run-r-1"));
  for (const n of NOISE) writeFileSync(join(d.root, "evidence", "run-r-1", n), "x");
  const r = storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  assert.ok(r.valid && r.number === 1);
  assert.deepEqual(listHandoffNumbers(d).map((h) => h.number), [1]);
  const bad = storeHandoff(d, "garbage", { runId: "r-1" });
  assert.ok(!bad.valid && bad.evidencePath?.endsWith("invalid-handoff-001.json") === true);
  // all 64 evidence slots stay usable: the litter does not count against the limit
  for (let i = 0; i < MAX_EVIDENCE_FILES_PER_RUN; i++) storeEvidence(d, "r-1", `f${i}`, "x");
  assert.equal(code(() => storeEvidence(d, "r-1", "over", "x")), "too_large");
  const diff = verifyDossier(d, before);
  assert.ok(!diff.added.some((p) => NOISE.some((n) => p.endsWith(n))), JSON.stringify(diff.added));
  // a dossier that only gained litter is intact
  const clean = makeDossier().dossier;
  const snap = snapshotDossier(clean);
  writeFileSync(join(clean.root, "handoffs", ".DS_Store"), "x");
  writeFileSync(join(clean.root, "Icon\r"), "x");
  assert.equal(verifyDossier(clean, snap).intact, true);
});

test("an ignored name does not hide a symlink or directory, and look-alikes of handoffs stay errors", () => {
  const makers = [
    (dir: string) => symlinkSync("/etc/hostname", join(dir, ".DS_Store")),
    (dir: string) => symlinkSync("/etc/hostname", join(dir, "._x")),
    (dir: string) => mkdirSync(join(dir, ".localized")),
    (dir: string) => mkdirSync(join(dir, "Icon\r")),
    (dir: string) => symlinkSync("/etc/hostname", join(dir, "002.claim")),
  ];
  for (const make of makers) {
    const { dossier: d } = makeDossier();
    make(join(d.root, "handoffs"));
    assert.equal(code(() => listHandoffNumbers(d)), "corrupt");
  }
});
