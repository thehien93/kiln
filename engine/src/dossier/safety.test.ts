import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DossierError, MAX_BRIEF_BYTES, MAX_EVIDENCE_FILES_PER_RUN, MAX_EVIDENCE_FILE_BYTES, encodeSegment, snapshotDossier, storeBrief,
  storeEvidence, storeHandoff, storeVerifyResult, sweepTempFiles, taskDirName, readHandoff, openDossier, initDossier, freezeContract,
  diffSnapshots, verifyDossier,
} from "./index.ts";
import { PLAN, TASK_YAML, handoff, makeDossier, makeHome } from "./fixtures.ts";
import { writeFileAtomic } from "./safe-fs.ts";

const CHILD = fileURLToPath(new URL("./child.ts", import.meta.url));

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof DossierError, String(err));
    return err.code;
  }
  return "none";
}

test("task folder names are safe, injective and collision-free on a case-insensitive file system", () => {
  const ids = ["p#1", "p#1@v2", "p#1@v10", "p#A", "p#a", "p#AB", "p#aB", "p#Ab", "p#a.b", "p#a-b", "p#a_b", "p#1.2"];
  const names = ids.map(taskDirName);
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, ids.length);
  for (const n of names) assert.match(n, /^[a-z0-9._+-]+$/);
  assert.equal(taskDirName("wedding-invite#142@v2"), "wedding-invite+0142+1v2");
  assert.equal(encodeSegment("A"), "+a");
  for (const bad of ["../x#1", "p#a/b", "p", "#1", "p#1@v", "P#1", "p#" + "a".repeat(200), "p#a\0"]) {
    assert.equal(code(() => taskDirName(bad)), "bad_name", bad);
  }
  assert.equal(taskDirName("p#.."), "p+0..");
});

test("two task ids that differ only by version or punctuation get separate dossiers (case is refused at the schema; taskDirName keeps it injective)", () => {
  const home = makeHome();
  const y = (id: string) => TASK_YAML.replace("wedding-invite#142", id);
  const a = initDossier(home, "wedding-invite", y("wedding-invite#a.b")).dossier;
  const b = initDossier(home, "wedding-invite", y("wedding-invite#a")).dossier;
  const c = initDossier(home, "wedding-invite", y("wedding-invite#a@v2")).dossier;
  assert.equal(new Set([a.root, b.root, c.root].map((p) => p.toLowerCase())).size, 3);
});

test("task.yaml and the contract are frozen", () => {
  const { dossier: d } = makeDossier();
  assert.equal(code(() => initDossier(d.root.split("/projects/")[0]!, "wedding-invite", TASK_YAML.replace("RSVP", "RSVPX"))), "frozen");
  freezeContract(d, PLAN, "# contract");
  freezeContract(d, PLAN, "# contract");
  assert.equal(code(() => freezeContract(d, PLAN, "# changed")), "frozen");
});

test("a write killed with SIGKILL in the middle leaves the old file intact", async () => {
  for (const stage of ["partial", "synced"]) {
    const { dossier: d } = makeDossier();
    writeFileSync(join(d.root, "progress.json"), "OLD-CONTENT");
    const child = spawn(process.execPath, [CHILD, "killwrite", d.root, "progress.json", stage], { env: {}, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.stdout.on("data", (buf: Buffer) => {
        if (buf.toString().includes(stage)) resolve();
      });
      child.on("exit", () => reject(new Error("child exited before reaching the write stage")));
    });
    child.removeAllListeners("exit");
    const exited = new Promise((r) => child.on("exit", (c, s) => r(s ?? c)));
    child.kill("SIGKILL");
    assert.equal(await exited, "SIGKILL");
    assert.equal(readFileSync(join(d.root, "progress.json"), "utf8"), "OLD-CONTENT", stage);
    const leftovers = readdirSync(d.root).filter((n) => n.endsWith(".kiln-tmp"));
    assert.equal(leftovers.length, 1, `temp leftover at stage ${stage}`);
    // the leftover is part of the checksum (nothing in the dossier is invisible); a later write succeeds and the sweep clears it
    const snap = snapshotDossier(d);
    assert.ok(Object.keys(snap.files).some((p) => p.endsWith(".kiln-tmp")));
    writeFileAtomic(d.root, ["progress.json"], new TextEncoder().encode("NEW"), { mode: "replace" });
    assert.equal(readFileSync(join(d.root, "progress.json"), "utf8"), "NEW");
    assert.deepEqual(sweepTempFiles(d, 0).length, 1);
    assert.equal(readdirSync(d.root).filter((n) => n.endsWith(".kiln-tmp")).length, 0);
    assert.deepEqual(diffSnapshots(snap, snapshotDossier(d)).removed.length, 1);
  }
});

test("a symlink planted in the dossier is never followed for writes or reads", () => {
  const { home, dossier: d } = makeDossier();
  const outside = join(home, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.json"), "SECRET");
  // directory link: handoffs -> outside
  rmSync(join(d.root, "handoffs"), { recursive: true });
  symlinkSync(outside, join(d.root, "handoffs"));
  assert.equal(code(() => storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" })), "symlink");
  assert.equal(code(() => readHandoff(d, 1)), "symlink");
  assert.deepEqual(readdirSync(outside), ["secret.json"]);
  // file link: progress.json -> outside file; evidence/run dir link
  symlinkSync(join(outside, "secret.json"), join(d.root, "progress.json"));
  assert.equal(code(() => writeFileAtomic(d.root, ["progress.json"], new TextEncoder().encode("X"), { mode: "replace" })), "symlink");
  mkdirSync(join(d.root, "evidence", "run-r-2"));
  rmSync(join(d.root, "evidence", "run-r-2"), { recursive: true });
  symlinkSync(outside, join(d.root, "evidence", "run-r-2"));
  assert.equal(code(() => storeEvidence(d, "r-2", "a.txt", "x")), "symlink");
  assert.equal(readFileSync(join(outside, "secret.json"), "utf8"), "SECRET");
  assert.deepEqual(readdirSync(outside), ["secret.json"]);
  // the checksum lists links by target text and does not read through them
  const snap = snapshotDossier(d);
  assert.equal(snap.files["progress.json"], `symlink:${join(outside, "secret.json")}`);
  assert.equal(snap.files["handoffs"], `symlink:${outside}`);
});

test("a symlinked dossier folder or task folder is refused", () => {
  const { home, dossier: d } = makeDossier();
  const elsewhere = join(home, "elsewhere");
  mkdirSync(elsewhere);
  const taskDir = d.root;
  const moved = `${taskDir}-real`;
  writeFileSync(join(elsewhere, "x"), "1");
  rmSync(taskDir, { recursive: true });
  symlinkSync(elsewhere, taskDir);
  assert.equal(code(() => openDossier(home, "wedding-invite", "wedding-invite#142")), "symlink");
  assert.equal(code(() => snapshotDossier(d)), "symlink");
  assert.ok(!existsSync(moved));
});

test("evidence and briefs are stored per run, with size limits and without overwriting", () => {
  const { dossier: d } = makeDossier();
  const f = storeEvidence(d, "r-1", "diffstat.txt", "1 file changed");
  assert.equal(f.path, "evidence/run-r-1/diffstat.txt");
  assert.equal(code(() => storeEvidence(d, "r-1", "diffstat.txt", "again")), "exists");
  assert.equal(code(() => storeEvidence(d, "r-1", "big.bin", new Uint8Array(MAX_EVIDENCE_FILE_BYTES + 1))), "too_large");
  for (const bad of ["../x", "a/b", ".hidden", "", "x.kiln-tmp", "a b"]) assert.equal(code(() => storeEvidence(d, "r-1", bad, "x")), "bad_name", bad);
  assert.equal(code(() => storeEvidence(d, "../r", "a", "x")), "bad_name");
  assert.equal(storeEvidence(d, "R-1", "diffstat.txt", "other run, differs by case").path, "evidence/run-+r-1/diffstat.txt");
  for (let i = 1; i < MAX_EVIDENCE_FILES_PER_RUN; i++) storeEvidence(d, "r-1", `f${i}`, "x");
  assert.equal(code(() => storeEvidence(d, "r-1", "one-more", "x")), "too_large");
  assert.equal(storeBrief(d, "r-1", "# brief").path, "brief/run-r-1.md");
  assert.equal(code(() => storeBrief(d, "r-1", "again")), "exists");
  assert.equal(code(() => storeBrief(d, "r-2", "x".repeat(MAX_BRIEF_BYTES + 1))), "too_large");
});

test("verify results are validated before they are stored", () => {
  const { dossier: d } = makeDossier();
  const ok = storeVerifyResult(d, "r-1", JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] }));
  assert.equal(ok.stored.path, "evidence/run-r-1/verify.json");
  assert.throws(() => storeVerifyResult(d, "r-2", JSON.stringify({ passed: true, tiers: [] })), /verify_inconsistent/);
  assert.ok(!existsSync(join(d.root, "evidence", "run-r-2")));
});

test("the checksum covers the whole dossier and names what changed, was added and was removed", () => {
  const { dossier: d } = makeDossier();
  storeHandoff(d, JSON.stringify(handoff("r-1")), { runId: "r-1" });
  storeEvidence(d, "r-1", "keep.txt", "k");
  storeEvidence(d, "r-1", "gone.txt", "g");
  const before = snapshotDossier(d);
  assert.equal(verifyDossier(d, before).intact, true);
  writeFileSync(join(d.root, "handoffs", "001-implement.json"), "tampered");
  rmSync(join(d.root, "evidence", "run-r-1", "gone.txt"));
  writeFileSync(join(d.root, "extra.txt"), "new");
  mkdirSync(join(d.root, "newdir"));
  const after = snapshotDossier(d);
  assert.notEqual(after.checksum, before.checksum);
  assert.deepEqual(diffSnapshots(before, after), {
    changed: ["handoffs/001-implement.json"],
    added: ["extra.txt", "newdir"],
    removed: ["evidence/run-r-1/gone.txt"],
  });
  const v = verifyDossier(d, before);
  assert.equal(v.intact, false);
  assert.deepEqual(v.removed, ["evidence/run-r-1/gone.txt"]);
  // a change that keeps size and mtime-like metadata is still found, because content is hashed
  const same = snapshotDossier(d);
  writeFileSync(join(d.root, "extra.txt"), "NEW");
  assert.deepEqual(verifyDossier(d, same).changed, ["extra.txt"]);
});

test("a file planted with the temp suffix shows up in the checksum report", () => {
  const { dossier: d } = makeDossier();
  const before = snapshotDossier(d);
  writeFileSync(join(d.root, ".x.kiln-tmp"), "planted");
  assert.deepEqual(verifyDossier(d, before).added, [".x.kiln-tmp"]);
});

test("the module runs no process: no non-test source imports child_process", () => {
  const dir = fileURLToPath(new URL(".", import.meta.url));
  const excluded = new Set(["child.ts", "fixtures.ts"]);
  const sources = readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts") && !excluded.has(n));
  assert.ok(sources.length >= 10);
  for (const n of sources) assert.doesNotMatch(readFileSync(join(dir, n), "utf8"), /child_process|docker|spawn\(|execFile/i, n);
});
