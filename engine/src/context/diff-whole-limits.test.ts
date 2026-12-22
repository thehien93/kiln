import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NOT_PROVED, wholeDiffProblems } from "./diff-whole.ts";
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
    "the text of a hunk line when the counts stay the same",
    "the start line numbers of a hunk header and the text after the closing @@",
    "a `\\ No newline at end of file` marker: its presence and its place",
    "the order of the hunks of one file",
  ]);
});

test("both texts list every item of the pinned list", () => {
  const whole = readFileSync(new URL("./diff-whole.ts", import.meta.url), "utf8").replaceAll("\n * ", " ");
  const brief = readFileSync(new URL("./eval-brief.ts", import.meta.url), "utf8").replaceAll("\n   * ", " ");
  for (const item of NOT_PROVED) {
    assert.ok(whole.includes(item), `diff-whole.ts lacks: ${item}`);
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
