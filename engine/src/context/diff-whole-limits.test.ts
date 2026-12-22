import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MAX_SUMMARY_BYTES, NOT_PROVED, wholeDiffProblems } from "./diff-whole.ts";
import { CASES, inPosition } from "./fixtures/cases.ts";
import { realGit } from "./fixtures/real-diff.ts";
import type { RealGit } from "./fixtures/real-diff.ts";

// Finding 3 of #117: what "whole" does not prove is written down (head comment of diff-whole.ts, doc of EvalBriefInput.diff)
// and pinned here: each item is applied to a real diff and no problem is found. If a later change closes one of them, this
// test fails and the list and both texts must change with it.
const real = (name: string): RealGit => realGit(inPosition(CASES.find((c) => c.name === name)!, "last"));
const run = (r: RealGit, d: string): string[] => wholeDiffProblems(d, r);

test("the list of what is not proved is exactly this", () => {
  assert.deepEqual([...NOT_PROVED], [
    "the text, the order and the kind (context, `+`, `-`) of the hunk lines when the counts stay the same",
    "the start line numbers of a hunk header and the text after the closing @@",
    "a `\\ No newline at end of file` marker: its presence and its place",
    "the order of the hunks of one file",
  ]);
});

test("both texts list every item of the pinned list", () => {
  // Only the head comment of diff-whole.ts counts: the file also holds NOT_PROVED itself, so a search of the whole file proves nothing.
  const wholeSrc = readFileSync(new URL("./diff-whole.ts", import.meta.url), "utf8");
  const end = wholeSrc.indexOf("export type GitSummaries");
  assert.ok(end > 0, "the marker after the head comment is found");
  const head = wholeSrc.slice(0, end).replaceAll("\n * ", " ");
  const brief = readFileSync(new URL("./eval-brief.ts", import.meta.url), "utf8").replaceAll("\n   * ", " ");
  for (const item of NOT_PROVED) {
    assert.ok(head.includes(item), `the head comment of diff-whole.ts lacks: ${item}`);
    assert.ok(brief.includes(item), `EvalBriefInput.diff lacks: ${item}`);
  }
});

test("1. the text of a hunk line changes, the counts stay: no problem", () => {
  const r = real("edit, two hunks");
  const changed = r.diff.replace("-line 2\n", "-ANOTHER TEXT\n").replace(/^ line 10$/m, " other context");
  assert.notEqual(changed, r.diff);
  assert.deepEqual(run(r, changed), []);
  const added = real("add, text");
  assert.deepEqual(run(added, added.diff.replace("+line 3\n", "+EVIL\n")), []);
});

test("1b. the order and the kind of hunk lines change, the counts stay: a - and a + line swapped, two + lines swapped, a change line and a context line swapped: no problem", () => {
  const swapAt = (diff: string, pick: (lines: string[], i: number) => boolean): string => {
    const lines = diff.split("\n");
    const i = lines.findIndex((_, k) => k + 1 < lines.length && pick(lines, k));
    assert.ok(i >= 0, "a pair of that shape exists in the diff");
    [lines[i], lines[i + 1]] = [lines[i + 1]!, lines[i]!];
    return lines.join("\n");
  };
  const body = (l: string | undefined): boolean => l !== undefined && /^[-+ ]/.test(l) && !l.startsWith("---") && !l.startsWith("+++");
  const two = real("edit, two hunks");
  const minusPlus = swapAt(two.diff, (l, k) => l[k]!.startsWith("-") && body(l[k]) && l[k + 1]!.startsWith("+") && body(l[k + 1]));
  assert.notEqual(minusPlus, two.diff);
  assert.deepEqual(run(two, minusPlus), [], "a - line and a + line swapped");
  const ctx = swapAt(two.diff, (l, k) => l[k]!.startsWith(" ") && body(l[k + 1]) && !l[k + 1]!.startsWith(" "));
  assert.notEqual(ctx, two.diff);
  assert.deepEqual(run(two, ctx), [], "a context line and a change line swapped");
  const add = real("add, text");
  const plusPlus = swapAt(add.diff, (l, k) => l[k]!.startsWith("+") && body(l[k]) && l[k + 1]!.startsWith("+") && body(l[k + 1]));
  assert.notEqual(plusPlus, add.diff);
  assert.deepEqual(run(add, plusPlus), [], "two + lines swapped");
});

/** What git itself prints for one modified file with a one-character path, in a scratch repository of the given hash. */
function rawBytesOfOneFile(format: "sha1" | "sha256"): number {
  const dir = mkdtempSync(join(tmpdir(), "kiln-raw-"));
  try {
    const git = (...a: string[]): Buffer => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, env: { PATH: process.env["PATH"] ?? "", HOME: dir } });
    git("init", "-q", `--object-format=${format}`);
    writeFileSync(join(dir, "a"), "a\n");
    git("add", "a");
    git("commit", "-qm", "1");
    writeFileSync(join(dir, "a"), "b\n");
    return git("diff", "--raw", "-z", "--no-abbrev", "HEAD").length;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the summary limit: the sha1 worst case (150,000 files, one-character paths) has a --raw under MAX_SUMMARY_BYTES, and a sha256 one with that many files is refused", () => {
  const sections = 150_000;
  assert.equal(MAX_SUMMARY_BYTES, 16 * 1024 * 1024);
  // The comment says 102 bytes (sha1) and 160 bytes (sha256) a file; git prints no more than that (measured: 101 and 149).
  const one1 = rawBytesOfOneFile("sha1");
  const one256 = rawBytesOfOneFile("sha256");
  assert.ok(one1 <= 102 && one1 > 90, `sha1 entry ${one1}`);
  assert.ok(one256 <= 160 && one256 > 140, `sha256 entry ${one256}`);
  assert.ok(sections * 102 < MAX_SUMMARY_BYTES, "with the 102 of the comment, the worst case is under the limit");
  assert.ok(sections * 160 > MAX_SUMMARY_BYTES, "with the 160 of the comment, a sha256 repository with that many files is over it");
  const entry = (hex: number, i: number): Buffer => Buffer.from(`:100644 100644 ${"1".repeat(hex)} ${"2".repeat(hex)} M\0${String.fromCharCode(97 + (i % 26))}\0`, "latin1");
  assert.equal(entry(40, 0).length, one1, "the entries built here have the length git prints");
  const sha1 = Buffer.concat(Array.from({ length: sections }, (_, i) => entry(40, i)));
  assert.ok(sha1.length < MAX_SUMMARY_BYTES, `${sha1.length} bytes`);
  const none = Buffer.alloc(0);
  assert.ok(!wholeDiffProblems("", { numstat: none, raw: sha1 }).some((p) => /is over/.test(p)), "the sha1 worst case is not refused for its size");
  const sha256 = Buffer.concat(Array.from({ length: 120_000 }, (_, i) => entry(64, i)));
  assert.ok(sha256.length > MAX_SUMMARY_BYTES, `${sha256.length} bytes`);
  assert.ok(wholeDiffProblems("", { numstat: none, raw: sha256 }).some((p) => /--raw -z output is over/.test(p)));
});

test("2. the start line numbers of a hunk header and the text after @@ change: no problem", () => {
  const r = real("edit, two hunks");
  const m = /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@/m.exec(r.diff)!;
  const moved = r.diff.replace(m[0], `@@ -${Number(m[1]) + 40}${m[2] ?? ""} +${Number(m[3]) + 40}${m[4] ?? ""} @@ some heading text`);
  assert.notEqual(moved, r.diff);
  assert.deepEqual(run(r, moved), []);
});

test("3. a no-newline marker added in the middle of a hunk, in a place git never prints it, or removed: no problem", () => {
  const nl = real("edit, no newline at the end of the new file");
  assert.ok(nl.diff.endsWith("\\ No newline at end of file\n"));
  assert.deepEqual(run(nl, nl.diff.slice(0, -"\\ No newline at end of file\n".length)), [], "the marker removed");
  const two = real("edit, two hunks");
  const lines = two.diff.split("\n");
  const at = lines.findIndex((l) => l.startsWith("+") && !l.startsWith("+++"));
  lines.splice(at + 1, 0, "\\ No newline at end of file");
  assert.deepEqual(run(two, lines.join("\n")), [], "a marker in the middle of a hunk");
});

test("4. two hunks of one file swapped: no problem", () => {
  const r = real("edit, two hunks");
  const idx = r.diff.split("\n");
  const start = r.diff.slice(0, r.diff.lastIndexOf("diff --git")).split("\n").length - 1; // the case is the last section
  const first = idx.findIndex((l, i) => i > start && l.startsWith("@@"));
  const second = idx.findIndex((l, i) => i > first && l.startsWith("@@"));
  assert.ok(first > start && second > first, "the last section has two hunks");
  const swapped = [...idx.slice(0, first), ...idx.slice(second, idx.length - 1), ...idx.slice(first, second), ""].join("\n");
  assert.notEqual(swapped, r.diff);
  assert.deepEqual(run(r, swapped), []);
});

test("the things that ARE proved still show: the same edits that change a count are found", () => {
  const r = real("edit, two hunks");
  const lines = r.diff.split("\n");
  const at = lines.findIndex((l) => l.startsWith("+") && !l.startsWith("+++"));
  assert.ok(run(r, [...lines.slice(0, at), "+extra", ...lines.slice(at)].join("\n")).length > 0, "an added line breaks the hunk count or the numstat");
});

test("a summary that is a patch is refused: --unified is never given to --numstat or --raw", () => {
  const withU = realGit({ ...inPosition(CASES.find((c) => c.name === "edit, two hunks")!, "last"), flags: ["--full-index", "-U1"] });
  assert.match(withU.raw.toString("latin1"), /\n@@ |\0@@ |diff --git/, "git printed a patch into --raw because of -U");
  const found = wholeDiffProblems(withU.diff, withU);
  assert.ok(found.some((p) => /^--(raw|numstat) -z/.test(p)), found.join(" | "));
  const noU = realGit(inPosition(CASES.find((c) => c.name === "edit, two hunks")!, "last"));
  assert.deepEqual(wholeDiffProblems(withU.diff, { raw: noU.raw, numstat: noU.numstat }), [], "the diff may use -U when the summaries do not");
});
