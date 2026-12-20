import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDiff } from "./diff-lines.ts";
import { wholeDiffProblems } from "./diff-whole.ts";
import { CASES, inPosition } from "./fixtures/cases.ts";
import type { Position } from "./fixtures/cases.ts";
import { realGit } from "./fixtures/real-diff.ts";
import type { RealGit } from "./fixtures/real-diff.ts";

// `wholeDiffProblems` against real git: every combination of header and content (CASES), first, in the middle and last of
// a diff, whole and cut after every line. The row count hides a lost section only in the last position, so all three run.
const POSITIONS: Position[] = ["first", "middle", "last"];
const NO_NEWLINE = "\\ No newline at end of file";
const REAL = new Map<string, RealGit>();
for (const c of CASES) for (const pos of POSITIONS) { const k = inPosition(c, pos); REAL.set(k.name, realGit(k)); }

test("the corpus is what it claims: every case in every position, with its filler files", () => {
  assert.equal(REAL.size, CASES.length * 3);
  assert.ok(CASES.length >= 45);
  for (const [name, r] of REAL) {
    const n = (r.diff.match(/^diff --git /gm) ?? []).length;
    assert.ok(n >= (name.endsWith("(middle)") ? 3 : 2), `${name}: ${n} sections`);
    assert.ok(r.raw.length > 0 && r.numstat.length > 0, name);
  }
});

test("a whole real diff has no problem, for every case, first, in the middle and last", () => {
  for (const [name, r] of REAL) assert.deepEqual(wholeDiffProblems(r.diff, r), [], name);
});

test("a real diff cut after every line is refused by the parser or has a problem, except a cut that loses only the last no-newline marker", () => {
  let problems = 0;
  let refused = 0;
  const unseen: string[] = [];
  for (const [name, r] of REAL) {
    const all = r.diff.split("\n").slice(0, -1);
    for (let k = 0; k < all.length; k++) {
      const cut = k === 0 ? "" : all.slice(0, k).join("\n") + "\n";
      if (parseDiff(cut).sections === undefined) { refused++; continue; }
      const found = wholeDiffProblems(cut, r);
      if (found.length > 0) { problems++; continue; }
      unseen.push(`${name} @${k}`);
      assert.deepEqual(all.slice(k), [NO_NEWLINE], `${name}: a cut after line ${k} (${all[k - 1]}) was not seen and loses more than the last marker`);
    }
  }
  assert.ok(problems > 300 && refused > 1000, `${problems} problems and ${refused} refusals: the corpus is too small`);
  // the exceptions: exactly the cases whose diff ends with the marker, and every one of them is a cut before it
  const ending = [...REAL].filter(([, r]) => r.diff.endsWith(`${NO_NEWLINE}\n`)).map(([n]) => n);
  assert.ok(ending.length >= 3, "the no-newline cases are in the corpus");
  assert.deepEqual(new Set(unseen.map((u) => u.replace(/ @\d+$/, ""))), new Set(ending.filter((n) => unseen.some((u) => u.startsWith(`${n} @`)))));
  assert.ok(unseen.length >= 3, `the exception exists: ${unseen.length}`);
});

test("the cut of the review: a binary file with a mode change and changed content, last, cut after `new mode`", () => {
  const r = REAL.get("mode change with binary edit (last)")!;
  const all = r.diff.split("\n").slice(0, -1);
  const at = all.findIndex((l) => l.startsWith("new mode ")) + 1;
  const cut = all.slice(0, at).join("\n") + "\n";
  assert.equal(parseDiff(cut).problem, undefined, "the parser accepts it: a mode change is a whole section");
  const found = wholeDiffProblems(cut, r);
  assert.ok(found.some((p) => /index line/.test(p)), found.join("; "));
});

test("each comparison has a problem of its own when one value of the real summaries is changed", () => {
  const base = REAL.get("rename with edit and mode (middle)")!;
  const raw = base.raw.toString("latin1");
  const num = base.numstat.toString("latin1");
  const run = (r: string, n: string): string[] => wholeDiffProblems(base.diff, { raw: Buffer.from(r, "latin1"), numstat: Buffer.from(n, "latin1") });
  assert.deepEqual(run(raw, num), []);
  const first = raw.indexOf("\0") + 1; // first path of the first entry
  const cases: [string, string[]][] = [
    ["status", run(raw.replace(/ M\0/, " T\0"), num)],
    ["a mode", run(raw.replace(/^:100644 100644/, ":100644 100755"), num)],
    ["old id", run(raw.replace(/ [0-9a-f]{40} [0-9a-f]{40} M\0/, " " + "1".repeat(40) + " " + "2".repeat(40) + " M\0"), num)],
    ["a path", run(raw.slice(0, first) + "X" + raw.slice(first + 1), num)],
    ["added count", run(raw, num.replace(/^\d+\t/, "99\t"))],
    ["removed count", run(raw, num.replace(/^(\d+)\t\d+\t/, "$1\t99\t"))],
    ["binary row", run(raw, num.replace(/^\d+\t\d+\t/, "-\t-\t"))],
    ["entry count", run(raw, num.slice(num.indexOf("\0", num.indexOf("\0") + 1) + 1))],
  ];
  for (const [what, found] of cases) assert.ok(found.length > 0, `${what} changed and nothing was found`);
});

test("both summaries are parsed strictly: anything unexpected is a problem", () => {
  const r = REAL.get("rename with edit and mode (last)")!;
  const bad = (raw: string, numstat: string): string[] => wholeDiffProblems(r.diff, { raw: Buffer.from(raw, "latin1"), numstat: Buffer.from(numstat, "latin1") });
  const raw = r.raw.toString("latin1");
  const num = r.numstat.toString("latin1");
  for (const [what, found] of [
    ["raw without the closing NUL", bad(raw.slice(0, -1), num)],
    ["numstat without the closing NUL", bad(raw, num.slice(0, -1))],
    ["raw, an unknown status", bad(raw.replace(/ R\d+\0/, " X\0"), num)],
    ["raw, a rename without its score", bad(raw.replace(/ R\d+\0/, " R\0"), num)],
    ["raw, a modify with a score", bad(raw.replace(/ M\0/, " M100\0"), num)],
    ["raw, an abbreviated id", bad(raw.replace(/[0-9a-f]{40}/, "abc1234"), num)],
    ["raw, a missing path", bad(raw.replace(/\0[^\0]*\0$/, "\0"), num)],
    ["raw, an empty path", bad(raw.replace(/ M\0[^\0]*\0/, " M\0\0"), num)],
    ["raw, garbage", bad("garbage\0", num)],
    ["numstat, a row without tabs", bad(raw, "12\0")],
    ["numstat, letters for counts", bad(raw, "a\tb\tpath\0")],
    ["numstat, a rename with one path", bad(raw, "1\t1\t\0one\0")],
    ["numstat, only one count is a dash", bad(raw, num.replace(/^\d+\t\d+\t/, "-\t1\t"))],
    ["numstat, garbage", bad(raw, "garbage\0")],
  ] as const) assert.ok(found.length > 0, what);
  assert.deepEqual(wholeDiffProblems("", { raw: Buffer.alloc(0), numstat: Buffer.alloc(0) }), [], "an empty diff and empty summaries agree");
  assert.ok(wholeDiffProblems("", r).length > 0, "an empty diff against a real change is a problem");
  assert.ok(wholeDiffProblems("free text\n", r).some((p) => /not plain git diff text/.test(p)), "text that is not a diff is reported");
});

test("a whole diff with a real change in a binary file's mode only: numstat `-` is accepted with an unchanged blob", () => {
  const r = REAL.get("mode change, binary (middle)")!;
  assert.match(r.numstat.toString("latin1"), /(?:^|\0)-\t-\ta\0/, "numstat prints - - for the binary mode change");
  assert.deepEqual(wholeDiffProblems(r.diff, r), []);
});
