import assert from "node:assert/strict";
import { chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseDiff } from "./diff-lines.ts";
import { wholeDiffProblems } from "./diff-whole.ts";
import { CASES, inPosition } from "./fixtures/cases.ts";
import type { Position } from "./fixtures/cases.ts";
import { lines, realGit, w } from "./fixtures/real-diff.ts";
import type { Kind, RealGit } from "./fixtures/real-diff.ts";

// One check at a time: change one value of the real `--raw` or `--numstat` output, or of the diff, and the problem must be
// the one for that value, not any problem (L45: a test that only asks for "some problem" passes when the check is gone).
const byName = (n: string, pos: Position = "last"): RealGit => realGit(inPosition(CASES.find((c) => c.name === n)!, pos));
const toks = (b: Buffer): string[] => b.toString("latin1").split("\0");
const buf = (t: readonly string[]): Buffer => Buffer.from(t.join("\0"), "latin1");
const lastEntry = (t: readonly string[]): number => t.findLastIndex((x, i) => x.startsWith(":") && t[i + 1] !== undefined);
type Edit = { raw?: (t: string[], at: number) => void; num?: (t: string[]) => void; diff?: (d: string) => string };
function problemsOf(r: RealGit, e: Edit): string[] {
  const rt = toks(r.raw);
  const nt = toks(r.numstat);
  e.raw?.(rt, lastEntry(rt));
  e.num?.(nt);
  return wholeDiffProblems(e.diff?.(r.diff) ?? r.diff, { raw: buf(rt), numstat: buf(nt) });
}
const has = (found: string[], re: RegExp, what: string): void => assert.ok(found.some((p) => re.test(p)), `${what}: ${found.join(" | ") || "no problem"}`);
const status = (t: string[], at: number, s: string): void => { t[at] = t[at]!.replace(/ [A-Z]\d*$/, ` ${s}`); };

test("status: the letter of --raw must be the one the diff header implies", () => {
  const r = byName("add, text");
  has(problemsOf(r, { raw: (t, at) => status(t, at, "M") }), /status A in the diff, M in --raw/, "A against M");
  const d = byName("delete, text");
  has(problemsOf(d, { raw: (t, at) => status(t, at, "A") }), /status D in the diff, A in --raw/, "D against A");
  has(problemsOf(byName("mode change, text"), { raw: (t, at) => status(t, at, "D") }), /status M in the diff, D in --raw/, "M against D");
  has(problemsOf(byName("rename, text"), { raw: (t, at) => status(t, at, "C100") }), /status R in the diff, C in --raw/, "R against C");
  has(problemsOf(byName("copy, text"), { raw: (t, at) => status(t, at, "R100") }), /status C in the diff, R in --raw/, "C against R");
});

test("type change: T takes the deleted and the new section of one name, and nothing else", () => {
  const t = byName("type change, file to symlink");
  assert.deepEqual(problemsOf(t, {}), []);
  has(problemsOf(t, { raw: (x, at) => status(x, at, "M") }), /status D in the diff, M in --raw/, "T read as M");
  has(problemsOf(byName("mode change, text"), { raw: (x, at) => status(x, at, "T") }), /sections for it, expected 2/, "T on the last section");
  has(problemsOf(byName("mode change, text", "middle"), { raw: (x, at) => status(x, at - 2, "T") }), /type change must be/, "T on two sections that are not a type change");
});

test("type change: a deleted and a new section of two different names are not a type change", () => {
  const k: Kind = { name: "delete a, add b", flags: ["--full-index", "--no-renames"], setup: (d) => w(d, "a", lines(5)), change: (d, g) => { g("rm", "-q", "a"); w(d, "b", lines(6)); } };
  const r = realGit(k);
  assert.deepEqual(wholeDiffProblems(r.diff, r), []);
  const rt = toks(r.raw);
  const one = [rt[0]!.replace(/ D$/, " T"), rt[1]!, ""];
  const found = wholeDiffProblems(r.diff, { raw: buf(one), numstat: Buffer.from("6\t5\ta\0", "latin1") });
  has(found, /type change must be a deleted section and a new section of the same name/, "different names");
});

test("score: a rename or copy carries the similarity of the diff, and only they do", () => {
  const sc = (t: string[], at: number, s: string): void => { t[at] = t[at]!.replace(/ ([RC])\d+$/, ` $1${s}`); };
  has(problemsOf(byName("rename with edit"), { raw: (t, at) => sc(t, at, "001") }), /similarity \d+ in the diff, 1 in --raw/, "rename score");
  has(problemsOf(byName("copy with edit"), { raw: (t, at) => sc(t, at, "001") }), /similarity \d+ in the diff, 1 in --raw/, "copy score");
});

test("paths: the diff, --raw and --numstat name the same files", () => {
  const same = (t: string[], at: number): void => { t[at + 1] = "other"; };
  has(problemsOf(byName("add, text"), { raw: same }), /paths \["a"\] in the diff, \["other"\] in --raw/, "raw path");
  has(problemsOf(byName("add, text"), { num: (t) => { t[t.length - 2] = t[t.length - 2]!.replace(/\ta$/, "\tother"); } }), /paths \["other"\] in --numstat, \["a"\] in --raw/, "numstat path");
  has(problemsOf(byName("rename, text"), { raw: (t, at) => { t[at + 2] = "other"; } }), /in --raw/, "rename target");
  has(problemsOf(byName("delete, text"), { raw: same }), /paths \["a"\] in the diff/, "deleted file");
});

test("modes: the old and new mode of the diff agree with --raw, also when the section prints none", () => {
  const mode = (which: "old" | "new", m: string) => (t: string[], at: number): void => {
    const [o, n, ...rest] = t[at]!.slice(1).split(" ");
    t[at] = `:${which === "old" ? m : o} ${which === "new" ? m : n} ${rest.join(" ")}`;
  };
  const c = byName("mode change, text");
  has(problemsOf(c, { raw: mode("old", "100755") }), /modes 100644\.\.100755 in the diff, 100755\.\.100755 in --raw/, "old mode");
  has(problemsOf(c, { raw: mode("new", "100644") }), /modes 100644\.\.100755 in the diff, 100644\.\.100644 in --raw/, "new mode");
  has(problemsOf(byName("rename, text"), { raw: mode("old", "100755") }), /modes null\.\.null in the diff, 100755\.\.100644 in --raw/, "a pure rename prints no mode: --raw must show none changed");
  has(problemsOf(byName("rename, text"), { raw: mode("new", "100755") }), /modes null\.\.null/, "pure rename, new side");
  has(problemsOf(byName("add, text"), { raw: mode("new", "100755") }), /modes 000000\.\.100644 in the diff/, "new file");
});

test("blob ids: unchanged content has one blob, changed content has an index line that is a prefix of the ids", () => {
  const e = byName("edit, text, abbreviated ids");
  const ids = (t: string[], at: number): [string, string] => [t[at]!.split(" ")[2]!, t[at]!.split(" ")[3]!];
  const set = (i: 2 | 3, f: (id: string, other: string) => string) => (t: string[], at: number): void => {
    const p = t[at]!.split(" ");
    p[i] = f(p[i]!, p[5 - i]!);
    t[at] = p.join(" ");
  };
  void ids;
  has(problemsOf(e, { raw: set(3, (_, o) => o) }), /the blob is the same in --raw and the diff has an index line/, "same blob, with an index line");
  has(problemsOf(e, { raw: set(3, (id) => `${id[0] === "1" ? "2" : "1"}${id.slice(1)}`) }), /does not match the blob ids/, "new id differs");
  has(problemsOf(e, { raw: set(2, (id) => `${id[0] === "1" ? "2" : "1"}${id.slice(1)}`) }), /does not match the blob ids/, "old id differs");
  const m = byName("mode change, text");
  has(problemsOf(m, { raw: set(3, (id) => `${id[0] === "1" ? "2" : "1"}${id.slice(1)}`) }), /the blob changed in --raw and the diff has no index line/, "changed blob, no index line");
});

test("numstat: counts, binary and the dash rows", () => {
  const row = (re: RegExp, to: string) => (t: string[]): void => { const i = t.findLastIndex((x) => re.test(x)); t[i] = t[i]!.replace(re, to); };
  const e = byName("edit, two hunks");
  has(problemsOf(e, { num: row(/^(\d+)\t(\d+)\t/, "9\t$2\t") }), /counts \+\d+ -\d+ in the diff, \+9 -\d+ in --numstat/, "added");
  has(problemsOf(e, { num: row(/^(\d+)\t(\d+)\t/, "$1\t9\t") }), /counts \+\d+ -\d+ in the diff, \+\d+ -9 in --numstat/, "removed");
  has(problemsOf(e, { num: row(/^(\d+)\t(\d+)\t/, "-\t-\t") }), /says binary, the diff has no Binary files line/, "binary row of a text change");
  has(problemsOf(e, { num: row(/^(\d+)\t(\d+)\t/, "-\t1\t") }), /only one of the two counts is `-`/, "one dash");
  has(problemsOf(e, { num: row(/^(\d+)\t(\d+)\t/, "1\t-\t") }), /only one of the two counts is `-`/, "one dash, other side");
  const b = byName("add, binary");
  has(problemsOf(b, { num: row(/^-\t-\t/, "0\t0\t") }), /counts \+0 -0 binary in the diff, \+0 -0 in --numstat/, "a numeric row for a binary file");
});

test("a deleted or new file whose section has no content lines must be the empty blob", () => {
  const t = byName("type change, symlink to file", "last");
  assert.deepEqual(problemsOf(t, {}), []);
  const cutD = (d: string): string => d.replace(/(deleted file mode 120000\nindex [0-9a-f]+\.\.[0-9a-f]+\n)--- a\/a\n\+\+\+ \/dev\/null\n@@ -1 \+0,0 @@\n-t\n\\ No newline at end of file\n/, "$1");
  assert.notEqual(cutD(t.diff), t.diff, "the deleted symlink section was found");
  has(problemsOf(t, { diff: cutD }), /the section has no content lines but the old blob is not empty/, "deleted, not empty");
  const a = byName("type change, binary file to symlink", "last");
  assert.deepEqual(problemsOf(a, {}), []);
  const cutA = (d: string): string => d.replace(/(new file mode 120000\nindex [0-9a-f]+\.\.[0-9a-f]+\n)--- \/dev\/null\n\+\+\+ b\/a\n@@ -0,0 \+1 @@\n\+t\n\\ No newline at end of file\n/, "$1");
  assert.notEqual(cutA(a.diff), a.diff, "the new symlink section was found");
  has(problemsOf(a, { diff: cutA }), /no content lines but the new blob is not empty/, "new, not empty");
});

test("the entry counts and the section count", () => {
  const r = byName("add, text", "middle");
  const dropRow = (t: string[]): void => { t.splice(t.length - 2, 1); };
  const extraRow = (t: string[]): void => { t.splice(t.length - 1, 0, t[t.length - 2]!); };
  has(problemsOf(r, { num: dropRow }), /^--raw has 3 entries and --numstat 2$/, "one row fewer");
  has(problemsOf(r, { num: extraRow }), /^--raw has 3 entries and --numstat 4$/, "one row more");
  has(wholeDiffProblems(r.diff.slice(0, r.diff.lastIndexOf("diff --git")), r), /the diff has 0 sections for it, expected 1/, "a whole section dropped");
  has(wholeDiffProblems(r.diff + r.diff.slice(0, r.diff.indexOf("diff --git", 5)), r), /^the diff has 4 sections, git lists 3$/, "a section added");
});

test("object format sha256: ids of 64 digits, and the empty blob is the sha256 one", () => {
  for (const name of ["add, empty", "delete, empty", "add, empty executable", "edit, text, abbreviated ids"]) {
    const r = realGit({ ...inPosition(CASES.find((c) => c.name === name)!, "middle"), sha256: true });
    assert.match(r.raw.toString("latin1"), /[0-9a-f]{64}/, `${name}: sha256 ids`);
    assert.deepEqual(wholeDiffProblems(r.diff, r), [], name);
  }
});

test("facts: what each section header says, in the terms of --raw", () => {
  const facts = (n: string, i = 0) => parseDiff(byName(n, "first").diff).sections![i]!.facts;
  const ID = /^[0-9a-f]{40}$/;
  const add = facts("add, text", 0);
  assert.deepEqual({ ...add, oldId: null, newId: null }, { status: "A", similarity: null, oldName: null, newName: "a", oldMode: "000000", newMode: "100644", oldId: null, newId: null, indexMode: null, body: true });
  assert.match(add.oldId!, /^0+$/);
  assert.match(add.newId!, ID);
  const del = facts("delete, text");
  assert.deepEqual([del.status, del.oldName, del.newName, del.oldMode, del.newMode, del.body], ["D", "a", null, "100644", "000000", true]);
  const exec = facts("add, executable text");
  assert.deepEqual([exec.oldMode, exec.newMode], ["000000", "100755"]);
  const delExec = parseDiff(realGit(inPosition({ name: "delete executable", setup: (d) => { w(d, "a", lines(3)); chmodSync(join(d, "a"), 0o755); }, change: (d) => unlinkSync(join(d, "a")) }, "first")).diff).sections![0]!.facts;
  assert.deepEqual([delExec.oldMode, delExec.newMode], ["100755", "000000"]);
  const mode = facts("mode change, text");
  assert.deepEqual([mode.status, mode.oldMode, mode.newMode, mode.oldId, mode.newId, mode.body], ["M", "100644", "100755", null, null, false]);
  const edit = facts("edit, two hunks");
  assert.deepEqual([edit.status, edit.oldMode, edit.newMode, edit.oldName, edit.newName], ["M", "100644", "100644", "a", "a"]);
  assert.match(edit.oldId!, ID);
  assert.notEqual(edit.oldId, edit.newId);
  const ren = facts("rename with edit");
  assert.deepEqual([ren.status, ren.oldName, ren.newName, ren.oldMode, ren.newMode], ["R", "a", "b", "100644", "100644"]);
  assert.ok(ren.similarity !== null && ren.similarity > 50 && ren.similarity < 100, `${ren.similarity}`);
  const pure = facts("rename, text");
  assert.deepEqual([pure.status, pure.similarity, pure.oldMode, pure.newMode, pure.oldId, pure.body], ["R", 100, null, null, null, false]);
  const cop = facts("copy, text");
  assert.deepEqual([cop.status, cop.similarity, cop.oldName, cop.newName], ["C", 100, "a", "b"]);
  const reordered = facts("rename with reorder");
  assert.deepEqual([reordered.status, reordered.similarity, reordered.body], ["R", 100, true]);
  const bin = facts("add, binary");
  assert.equal(bin.body, true, "a Binary files line is a body");
  const empty = facts("add, empty");
  assert.equal(empty.body, false);
});

test("type change: the counts of both sections are added, not only the first section's", () => {
  const t = byName("type change, file to symlink");
  assert.deepEqual(problemsOf(t, {}), []);
  const swap = (d: string): string => d.replace("@@ -0,0 +1 @@\n+t\n", "@@ -0,1 +1 @@\n-x\n+t\n");
  assert.notEqual(swap(t.diff), t.diff, "the symlink section was found");
  has(problemsOf(t, { diff: swap }), /^counts \+1 -21 in the diff, \+1 -20 in --numstat$/, "a removed line in the new section");
  const s = byName("type change, symlink to file");
  const add = (d: string): string => d.replace(/@@ -1 \+0,0 @@\n-t\n/, "@@ -1 +1 @@\n-t\n+y\n");
  assert.notEqual(add(s.diff), s.diff, "the deleted symlink section was found");
  has(problemsOf(s, { diff: add }), /^counts \+21 -1 in the diff, \+20 -1 in --numstat$/, "an added line in the deleted section");
});

// Finding 2 of #117: every id and mode of every header line, the middle of a type change included.
test("type change: the id of every side of both index lines is compared, the zero ids of the middle too", () => {
  const t = byName("type change, file to symlink");
  assert.deepEqual(problemsOf(t, {}), []);
  const ZERO = "0".repeat(40);
  const idx = t.diff.split("\n").filter((l) => l.startsWith("index "));
  assert.equal(idx.length >= 2, true);
  const del = idx.find((l) => l.endsWith(`..${ZERO}`) || l.includes(`..${ZERO} `))!;
  const add = idx.find((l) => l.startsWith(`index ${ZERO}..`))!;
  assert.ok(del !== undefined && add !== undefined, `${idx.join(" | ")}`);
  const flip = (id: string): string => `${id.slice(0, -1)}${id.endsWith("1") ? "2" : "1"}`;
  const edit = (from: string, to: string) => (d: string): string => { assert.ok(d.includes(from)); return d.replace(from, to); };
  const re = /does not match the blob ids of --raw/;
  has(problemsOf(t, { diff: edit(del, del.replace(`..${ZERO}`, `..${flip(ZERO)}`)) }), re, "the new id of the deleted section");
  has(problemsOf(t, { diff: edit(add, add.replace(`index ${ZERO}`, `index ${flip(ZERO)}`)) }), re, "the old id of the new section");
  const [dOld] = del.slice("index ".length).split("..");
  has(problemsOf(t, { diff: edit(del, del.replace(dOld!, flip(dOld!))) }), re, "the old id of the deleted section");
  const aNew = add.slice(add.indexOf("..") + 2).split(" ")[0]!;
  has(problemsOf(t, { diff: edit(add, add.replace(`..${aNew}`, `..${flip(aNew)}`)) }), re, "the new id of the new section");
  const both = problemsOf(t, { diff: (d) => d.replace(del, del.replace(`..${ZERO}`, `..${flip(ZERO)}`)).replace(add, add.replace(`index ${ZERO}`, `index ${flip(ZERO)}`)) });
  assert.equal(both.filter((x) => re.test(x)).length, 2, `both sections are reported: ${both.join(" | ")}`);
  // the issue's example, abbreviated: 0000000..3a0df71 changed to 0000001..3a0df71 in the second section
  const short = byName("type change, file to symlink");
  const abbreviated = short.diff.replaceAll(ZERO, "0000000");
  has(wholeDiffProblems(abbreviated.replace("index 0000000..", "index 0000001.."), short), re, "an abbreviated zero id");
});

test("the mode of an index line is the mode on both sides, and every mode line is compared with --raw", () => {
  const a = byName("add, text");
  assert.deepEqual(problemsOf(a, {}), []);
  has(problemsOf(a, { diff: (d) => d.replace(/^(index 0+\.\.[0-9a-f]+)$/m, "$1 100644") }), /the index line mode 100644 of \["a"\] is not the mode on both sides \(000000\.\.100644\)/, "a mode on the index line of a new file");
  const e = byName("edit, two hunks");
  has(problemsOf(e, { diff: (d) => d.replace(/^(index [0-9a-f]+\.\.[0-9a-f]+) 100644$/m, "$1 100755") }), /modes 100755\.\.100755 in the diff, 100644\.\.100644 in --raw/, "the mode of an index line against raw");
  const m = byName("mode change, text");
  has(problemsOf(m, { diff: (d) => d.replace("old mode 100644", "old mode 100755") }), /modes 100755\.\.100755 in the diff/, "old mode line");
  has(problemsOf(m, { diff: (d) => d.replace("new mode 100755", "new mode 100644") }), /modes 100644\.\.100644 in the diff/, "new mode line");
  const ix = byName("mode change with text edit");
  const withMode = (mode: string) => (d: string): string => d.replace(/^(index [0-9a-f]+\.\.[0-9a-f]+)$/m, `$1 ${mode}`);
  has(problemsOf(ix, { diff: withMode("100644") }), /the index line mode 100644 of \["a"\] is not the mode on both sides \(100644\.\.100755\)/, "an index mode equal to the old mode only");
  has(problemsOf(ix, { diff: withMode("100755") }), /the index line mode 100755 of \["a"\] is not the mode on both sides \(100644\.\.100755\)/, "an index mode equal to the new mode only");
  const ty = byName("type change, file to symlink");
  const newIdx = ty.diff.split("\n").find((l) => l.startsWith(`index ${"0".repeat(40)}..`))!;
  has(problemsOf(ty, { diff: (d) => d.replace(newIdx, `${newIdx} 120000`) }), /the index line mode 120000 of \["a"\] is not the mode on both sides \(000000\.\.120000\)/, "an index mode on the second section of a type change");
  has(problemsOf(byName("delete, text"), { diff: (d) => d.replace("deleted file mode 100644", "deleted file mode 100755") }), /modes 100755\.\.000000 in the diff/, "deleted file mode line");
  has(problemsOf(byName("add, text"), { diff: (d) => d.replace("new file mode 100644", "new file mode 100755") }), /modes 000000\.\.100755 in the diff/, "new file mode line");
});
