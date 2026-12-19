import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { diffProblem, parseDiff } from "./diff-lines.ts";

// The shapes of a diff section, from real `git diff` output (L82): every kind git prints is accepted, and a diff cut
// after every line is refused except at the cut points that look complete (listed in the last tests, L77, L85).
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
type Git = (...a: string[]) => string;
type Kind = { name: string; setup: (d: string, g: Git) => void; change: (d: string, g: Git) => void; flags?: string[]; files: string[] };

function realDiff(k: Kind): string {
  const dir = mkdtempSync(join(tmpdir(), "kiln-shape-"));
  try {
    const g: Git = (...a) => execFileSync("git", [...ID, ...a], { cwd: dir, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: dir }, stdio: ["ignore", "pipe", "ignore"] });
    g("init", "-q", "-b", "main");
    k.setup(dir, g);
    g("add", "-A");
    g("commit", "-q", "-m", "base");
    k.change(dir, g);
    g("add", "-A");
    g("commit", "-q", "-m", "SECRET commit message");
    return g("diff", ...(k.flags ?? ["--full-index"]), "HEAD~1", "HEAD");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const w = (d: string, f: string, c: string | Buffer): void => { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), c); };
const mv = (d: string, a: string, b: string): void => { mkdirSync(dirname(join(d, b)), { recursive: true }); renameSync(join(d, a), join(d, b)); };
const lines = (n: number, tail = ""): string => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("") + tail;
const bin = (seed: number, edit = false): Buffer => Buffer.from(Array.from({ length: 20000 }, (_, i) => (edit && i === 9999 ? 255 : (i * seed + (i >> 8)) % 251)));
const nested = (d: string, msg: string): void => {
  const sub = join(d, "sub");
  mkdirSync(sub, { recursive: true });
  const g = (...a: string[]): string => execFileSync("git", [...ID, ...a], { cwd: sub, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: d }, stdio: ["ignore", "pipe", "ignore"] });
  if (!existsSync(join(sub, ".git"))) g("init", "-q", "-b", "main");
  w(sub, "f", msg);
  g("add", "-A");
  g("commit", "-q", "-m", msg);
};
const MOVE = ["-M", "--full-index"];
const COPY = ["-C", "--find-copies-harder", "--full-index"];

const KINDS: Kind[] = [
  { name: "mode change only", setup: (d) => w(d, "a", lines(5)), change: (d) => chmodSync(join(d, "a"), 0o755), files: ["a"] },
  { name: "mode change with content", setup: (d) => w(d, "a", lines(5)), change: (d) => { chmodSync(join(d, "a"), 0o755); w(d, "a", lines(6)); }, files: ["a"] },
  { name: "pure rename", setup: (d) => w(d, "a", lines(20)), change: (d) => mv(d, "a", "b"), flags: MOVE, files: ["b"] },
  { name: "rename with edits", setup: (d) => w(d, "a", lines(20)), change: (d) => { mv(d, "a", "b"); w(d, "b", lines(21)); }, flags: MOVE, files: ["b"] },
  { name: "rename with mode change", setup: (d) => w(d, "a", lines(20)), change: (d) => { mv(d, "a", "b"); chmodSync(join(d, "b"), 0o755); }, flags: MOVE, files: ["b"] },
  { name: "rename with mode change and edits", setup: (d) => w(d, "a", lines(20)), change: (d) => { mv(d, "a", "b"); chmodSync(join(d, "b"), 0o755); w(d, "b", lines(21)); }, flags: MOVE, files: ["b"] },
  { name: "pure copy", setup: (d) => w(d, "a", lines(20)), change: (d) => copyFileSync(join(d, "a"), join(d, "b")), flags: COPY, files: ["b"] },
  { name: "copy with edits", setup: (d) => w(d, "a", lines(20)), change: (d) => { copyFileSync(join(d, "a"), join(d, "b")); w(d, "b", lines(21)); }, flags: COPY, files: ["b"] },
  { name: "empty file added", setup: (d) => w(d, "k", "k"), change: (d) => w(d, "e", ""), files: ["e"] },
  { name: "empty executable added", setup: (d) => w(d, "k", "k"), change: (d) => { w(d, "e", ""); chmodSync(join(d, "e"), 0o755); }, files: ["e"] },
  { name: "empty file deleted", setup: (d) => w(d, "e", ""), change: (d) => unlinkSync(join(d, "e")), files: ["e"] },
  { name: "file added", setup: (d) => w(d, "k", "k"), change: (d) => w(d, "n", "x\n"), files: ["n"] },
  { name: "file deleted", setup: (d) => w(d, "k", "k\n"), change: (d) => unlinkSync(join(d, "k")), files: ["k"] },
  { name: "file to symlink (type change)", setup: (d) => w(d, "a", "x\n"), change: (d) => { unlinkSync(join(d, "a")); symlinkSync("t", join(d, "a")); }, files: ["a", "a"] },
  { name: "symlink to file (type change)", setup: (d) => symlinkSync("t", join(d, "a")), change: (d) => { unlinkSync(join(d, "a")); w(d, "a", "x\n"); }, files: ["a", "a"] },
  { name: "symlink target changed", setup: (d) => symlinkSync("t", join(d, "s")), change: (d) => { unlinkSync(join(d, "s")); symlinkSync("u", join(d, "s")); }, files: ["s"] },
  { name: "submodule added", setup: (d) => w(d, "k", "k"), change: (d) => nested(d, "1"), files: ["sub"] },
  { name: "submodule changed", setup: (d) => nested(d, "1"), change: (d) => nested(d, "2"), files: ["sub"] },
  { name: "submodule removed", setup: (d) => nested(d, "1"), change: (d) => rmSync(join(d, "sub"), { recursive: true, force: true }), files: ["sub"] },
  { name: "binary modified", setup: (d) => w(d, "b", bin(3)), change: (d) => w(d, "b", bin(5)), flags: [], files: ["b"] },
  { name: "binary added", setup: (d) => w(d, "k", "k"), change: (d) => w(d, "b", bin(3)), flags: [], files: ["b"] },
  { name: "binary deleted", setup: (d) => w(d, "b", bin(3)), change: (d) => unlinkSync(join(d, "b")), flags: [], files: ["b"] },
  { name: "binary mode change", setup: (d) => w(d, "b", bin(3)), change: (d) => chmodSync(join(d, "b"), 0o755), flags: [], files: ["b"] },
  { name: "binary pure rename", setup: (d) => w(d, "b", bin(3)), change: (d) => mv(d, "b", "c"), flags: MOVE, files: ["c"] },
  { name: "binary rename with edits", setup: (d) => w(d, "b", bin(3)), change: (d) => { mv(d, "b", "c"); w(d, "c", bin(3, true)); }, flags: MOVE, files: ["c"] },
  { name: "binary pure copy", setup: (d) => w(d, "b", bin(3)), change: (d) => copyFileSync(join(d, "b"), join(d, "c")), flags: COPY, files: ["c"] },
  { name: "binary copy with edits", setup: (d) => w(d, "b", bin(3)), change: (d) => { copyFileSync(join(d, "b"), join(d, "c")); w(d, "c", bin(3, true)); }, flags: COPY, files: ["c"] },
  { name: "no newline at end of the old file", setup: (d) => w(d, "a", "x\ny"), change: (d) => w(d, "a", "x\ny\n"), files: ["a"] },
  { name: "no newline at end of the new file", setup: (d) => w(d, "a", "x\ny\n"), change: (d) => w(d, "a", "x\ny"), files: ["a"] },
  { name: "no newline at end of both", setup: (d) => w(d, "a", "x\ny"), change: (d) => w(d, "a", "x\nz"), files: ["a"] },
  { name: "two hunks", setup: (d) => w(d, "a", lines(60)), change: (d) => w(d, "a", lines(60).replace("line 2\n", "x\n").replace("line 55\n", "y\n")), files: ["a"] },
  { name: "names that git quotes", setup: (d) => w(d, "k", "k"), change: (d) => { w(d, "\u00e9 q.txt", "x\n"); w(d, "tab\there.txt", "x\n"); w(d, "x b/y.txt", "x\n"); }, files: ["\"tab\\there.txt\"", "x b/y.txt", "\"\\303\\251 q.txt\""] },
  { name: "several files in one diff", setup: (d) => { w(d, "a", lines(10)); w(d, "b", lines(10)); }, change: (d) => { w(d, "a", lines(11)); unlinkSync(join(d, "b")); w(d, "c", "c\n"); chmodSync(join(d, "a"), 0o755); }, files: ["a", "b", "c"] },
];

const REAL = new Map<string, string>(KINDS.map((k) => [k.name, realDiff(k)]));

test("the corpus holds the shapes it claims: a rename or copy that carries Binary files, a type change, a submodule", () => {
  assert.match(REAL.get("binary rename with edits")!, /^similarity index \d+%\nrename from b\nrename to c\nindex .*\nBinary files a\/b and b\/c differ\n/m);
  assert.match(REAL.get("binary copy with edits")!, /^copy from b\ncopy to c\nindex .*\nBinary files a\/b and b\/c differ\n/m);
  assert.match(REAL.get("submodule changed")!, /^-Subproject commit [0-9a-f]{40}\n\+Subproject commit [0-9a-f]{40}\n/m);
  assert.match(REAL.get("file to symlink (type change)")!, /deleted file mode 100644[\s\S]*new file mode 120000/);
  assert.match(REAL.get("mode change only")!, /^old mode 100644\nnew mode 100755\n$/m);
});

test("every kind of real git diff section is accepted, with its file name", () => {
  for (const k of KINDS) {
    const d = REAL.get(k.name)!;
    const r = parseDiff(d);
    assert.equal(r.problem, undefined, `${k.name}: ${d.slice(0, 400)}`);
    assert.deepEqual(r.sections?.map((x) => x.file), k.files, k.name);
  }
});

// The cut points that look complete, computed from the real lines and not from the parser: before the next `diff --git`,
// before the next `@@` after a hunk, before a `\ No newline` marker once the hunk counts are met, after `new mode`
// (a mode change is a complete section on its own, unless the header names two different files) and after the index line of a `new file mode` or `deleted file mode`
// header (an empty file added or deleted is a complete section on its own). Everything else is refused.
function looksComplete(all: readonly string[], k: number): boolean {
  if (k === all.length || all[k]!.startsWith("diff --git ")) return true;
  const prev = all[k - 1]!;
  const start = all.slice(0, k).map((l, i) => (l.startsWith("diff --git ") ? i : -1)).filter((i) => i >= 0).pop()!;
  const end = all.findIndex((l, i) => i > start && l.startsWith("diff --git "));
  const renames = all.slice(start, end < 0 ? all.length : end).some((l) => /^(rename|copy) from /.test(l)); // the names of the header differ: not a mode change
  if (prev.startsWith("new mode ") && !renames) return true;
  if (prev.startsWith("index ") && /^(new|deleted) file mode /.test(all[k - 2]!)) return true;
  let open = 0;
  let inBody = false;
  for (const l of all.slice(0, k)) {
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(l);
    if (h !== null) { open = Number(h[1] ?? 1) + Number(h[2] ?? 1); inBody = true; } // the sum reaches 0 only when both sides are met: see below
    else if (inBody && /^[ +-]/.test(l)) open -= l[0] === " " ? 2 : 1;
  }
  const bodyPrev = inBody && /^[ +-]/.test(prev) && !/^(\+\+\+|---) /.test(prev);
  const next = all[k]!;
  if (next.startsWith("@@")) return bodyPrev && open === 0;
  return next === "\\ No newline at end of file" && bodyPrev && open === 0;
}

test("a real diff cut after every line is refused, except at the cut points that look complete", () => {
  let refusedCuts = 0;
  for (const [name, d] of REAL) {
    const all = d.split("\n").slice(0, -1);
    for (let k = 1; k <= all.length; k++) {
      const cut = all.slice(0, k).join("\n") + "\n";
      const problem = diffProblem(cut);
      if (looksComplete(all, k)) assert.equal(problem, undefined, `${name} cut after line ${k} (${all[k - 1]}) looks complete`);
      else { assert.notEqual(problem, undefined, `${name} cut after line ${k} (${all[k - 1]}) must be refused`); refusedCuts++; }
    }
  }
  assert.ok(refusedCuts > 200, `only ${refusedCuts} cut points were refused: the corpus is too small`);
});

test("the cut points that look complete, named: between sections, between hunks, before the no-newline marker, and the empty diff", () => {
  const two = REAL.get("several files in one diff")!;
  const first = two.slice(0, two.indexOf("diff --git", 5));
  assert.equal(diffProblem(first), undefined, "a diff cut exactly between two sections looks complete");
  assert.deepEqual(parseDiff(first).sections?.map((x) => x.file), ["a"], "and then it holds only the sections before the cut");
  const hunks = REAL.get("two hunks")!;
  assert.equal(diffProblem(hunks.slice(0, hunks.indexOf("\n@@", hunks.indexOf("\n@@") + 1) + 1)), undefined, "a cut between two hunks looks complete");
  const nonl = REAL.get("no newline at end of the new file")!;
  assert.equal(diffProblem(nonl.slice(0, nonl.indexOf("\\ No newline"))), undefined, "a cut before the no-newline marker looks complete");
  const mode = REAL.get("mode change with content")!;
  assert.equal(diffProblem(mode.slice(0, mode.indexOf("index "))), undefined, "a cut after `new mode` looks like a mode change");
  const empty = REAL.get("file added")!;
  assert.equal(diffProblem(empty.slice(0, empty.indexOf("--- "))), undefined, "a cut after the index line of a new file looks like an empty file");
  assert.deepEqual(parseDiff("").sections, [], "an empty diff has no sections");
});

const IDX = "index 1111111..2222222 100644";
const T = ["--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b"];
const D = "diff --git a/x b/x";
const R = "diff --git a/x b/y";
const j = (...l: string[]): string => `${l.join("\n")}\n`;

test("each shape has a case that only it admits", () => {
  assert.equal(diffProblem(j(D, "old mode 100644", "new mode 100755")), undefined, "mode only");
  assert.equal(diffProblem(j(R, "similarity index 100%", "rename from x", "rename to y")), undefined, "pure rename");
  assert.equal(diffProblem(j(R, "similarity index 100%", "copy from x", "copy to y")), undefined, "pure copy");
  assert.equal(diffProblem(j(R, "old mode 100644", "new mode 100755", "similarity index 100%", "rename from x", "rename to y")), undefined, "pure rename with mode");
  assert.equal(diffProblem(j(D, "new file mode 100644", IDX)), undefined, "empty file added");
  assert.equal(diffProblem(j(D, "deleted file mode 100644", IDX)), undefined, "empty file deleted");
  assert.equal(diffProblem(j(D, IDX, ...T)), undefined, "content");
  assert.equal(diffProblem(j(D, "old mode 100644", "new mode 100755", IDX, ...T)), undefined, "content with mode change");
  assert.equal(diffProblem(j(D, "new file mode 100644", IDX, ...T)), undefined, "new file with content");
  assert.equal(diffProblem(j(D, "deleted file mode 100644", IDX, ...T)), undefined, "deleted file with content");
  assert.equal(diffProblem(j(R, "similarity index 90%", "rename from x", "rename to y", IDX, "--- a/x", "+++ b/y", "@@ -1 +1 @@", "-a", "+b")), undefined, "rename with edits");
  assert.equal(diffProblem(j(R, "old mode 100644", "new mode 100755", "similarity index 90%", "copy from x", "copy to y", IDX, "--- a/x", "+++ b/y", "@@ -1 +1 @@", "-a", "+b")), undefined, "copy with mode and edits");
  assert.equal(diffProblem(j(D, IDX, "Binary files a/x and b/x differ")), undefined, "binary");
  assert.equal(diffProblem(j(D, "new file mode 100644", IDX, "Binary files /dev/null and b/x differ")), undefined, "binary added");
  assert.equal(diffProblem(j(R, "similarity index 90%", "rename from x", "rename to y", IDX, "Binary files a/x and b/y differ")), undefined, "binary rename with edits");
});

test("a section git never prints is refused: repeated, out of order, missing or contradicting lines", () => {
  const bad: [string, string][] = [
    ["two index lines", j(D, IDX, IDX, ...T)],
    ["two mode pairs", j(D, "old mode 100644", "new mode 100755", "old mode 100644", "new mode 100755", IDX, ...T)],
    ["old mode without new mode", j(D, "old mode 100644", IDX, ...T)],
    ["new mode without old mode", j(D, "new mode 100755", IDX, ...T)],
    ["new mode before old mode", j(D, "new mode 100755", "old mode 100644", IDX, ...T)],
    ["index line, then mode lines, nothing else", j(D, IDX, "old mode 100644", "new mode 100755")],
    ["index line, then a file mode line, nothing else", j(D, IDX, "new file mode 100644")],
    ["index line, then rename lines, nothing else", j(R, IDX, "similarity index 100%", "rename from x", "rename to y")],
    ["mode change alone with an index line", j(D, "old mode 100644", "new mode 100755", IDX)],
    ["new file mode with deleted file mode", j(D, "new file mode 100644", "deleted file mode 100644", IDX, ...T)],
    ["new file mode with old mode", j(D, "old mode 100644", "new file mode 100644", IDX, ...T)],
    ["new file mode twice", j(D, "new file mode 100644", "new file mode 100644", IDX)],
    ["new file mode without an index line", j(D, "new file mode 100644")],
    ["deleted file mode without an index line", j(D, "deleted file mode 100644")],
    ["index line first, then mode lines", j(D, IDX, "old mode 100644", "new mode 100755", ...T)],
    ["index line after ---/+++", j(D, "--- a/x", "+++ b/x", IDX, "@@ -1 +1 @@", "-a", "+b")],
    ["no index line before ---", j(D, ...T)],
    ["--- and +++ with no hunk", j(D, IDX, "--- a/x", "+++ b/x")],
    ["index line alone", j(D, IDX)],
    ["rename without a similarity line", j(R, "rename from x", "rename to y")],
    ["rename with a lower similarity and nothing after it", j(R, "similarity index 90%", "rename from x", "rename to y")],
    ["similarity without rename lines", j(D, "similarity index 90%", IDX, ...T)],
    ["rename lines after the index line", j(R, "similarity index 90%", IDX, "rename from x", "rename to y", "--- a/x", "+++ b/y", "@@ -1 +1 @@", "-a", "+b")],
    ["similarity twice", j(R, "similarity index 100%", "similarity index 100%", "rename from x", "rename to y")],
    ["rename and copy in one section", j(R, "similarity index 100%", "rename from x", "copy to y")],
    ["Binary files without an index line", j(D, "Binary files a/x and b/x differ")],
    ["Binary files with a hunk", j(D, IDX, "Binary files a/x and b/x differ", "@@ -1 +1 @@", "-a", "+b")],
    ["Binary files twice", j(D, IDX, "Binary files a/x and b/x differ", "Binary files a/x and b/x differ")],
    ["Binary files after ---/+++", j(D, IDX, "--- a/x", "+++ b/x", "Binary files a/x and b/x differ")],
    ["a section with only diff --git", j(D)],
    ["empty section followed by a good one", j(D) + j(D, IDX, ...T)],
  ];
  for (const [why, d] of bad) {
    assert.notEqual(diffProblem(d), undefined, why);
    assert.notEqual(diffProblem(d + j("diff --git a/z b/z", IDX, "--- a/z", "+++ b/z", "@@ -1 +1 @@", "-a", "+b")), undefined, `${why}, then a valid section`);
    assert.notEqual(diffProblem(j("diff --git a/z b/z", IDX, "--- a/z", "+++ b/z", "@@ -1 +1 @@", "-a", "+b") + d), undefined, `${why}, as the last section`);
  }
  assert.match(diffProblem(j(D, IDX, IDX, ...T)) ?? "", /not a shape git prints.*idx idx/);
});
