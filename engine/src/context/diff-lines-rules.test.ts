import assert from "node:assert/strict";
import { test } from "node:test";
import { diffProblem, parseDiff } from "./diff-lines.ts";

// One test per rule of diff-lines.ts and diff-paths.ts (L24): each good form is accepted and each near miss is
// refused, so removing or loosening any single bound, prefix, alternative or anchor turns a test red.
const join = (...l: string[]): string => `${l.join("\n")}\n`;
const accepted = (d: string, why = ""): void => assert.equal(diffProblem(d), undefined, `${why} ${JSON.stringify(d)}`);
const refused = (d: string, why = ""): void => assert.notEqual(diffProblem(d), undefined, `${why} ${JSON.stringify(d)}`);

const EXT = "diff --git a/x b/x";
const GOOD = join(EXT, "index 1111111..2222222 100644", "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", " keep", "-old", "+new");
const SECOND = join("diff --git a/b.txt b/b.txt", "new file mode 100644", "index 0000000..3333333", "--- /dev/null", "+++ b/b.txt", "@@ -0,0 +1 @@", "+b");

function table(context: (line: string) => string, good: string[], bad: string[], name: string): void {
  test(`${name}: good forms load, every near miss is refused`, () => {
    for (const g of good) accepted(context(g), `good ${g}`);
    for (const b of bad) refused(context(b), `bad ${b}`);
  });
}
const ext = (l: string): string => join(EXT, l);
const hash = (n: number): string => "a".repeat(n);

table(ext, ["index 1234..abcd", `index ${hash(64)}..${hash(64)}`, "index 1234..abcd 100644", "index 0a1b..9f8e 100755"],
  ["index 123..abcd", "index 1234..abc", `index ${hash(65)}..abcd`, `index abcd..${hash(65)}`, "index 1234..abcd 10064", "index 1234..abcd 1006444", "index 1234..abcd 100648",
    "index 1234..abcd x", "index 1234..abcd 100644 x", "index 1234 abcd", "index 1234.abcd", "index 1234...abcd", "index 1234..ABCD", "index 12AB..abcd", "index 1234xxabcd", "index 1234.xabcd", "index 1234x.abcd", "index 12g4..abcd", "index 12g4..abcd", "x index 1234..abcd", " index 1234..abcd", "index 1234..abcd\t", "index  1234..abcd", "indexed 1234..abcd"], "index line");
table(ext, ["old mode 100644", "new mode 100755"],
  ["mode 100644", "old mode 10064", "old mode 1006444", "old mode 100648", "old mode 100644 x", "x old mode 100644", "older mode 100644", "old mode abcdef", "old  mode 100644", "new mode", "newer mode 100644", "old mode 100644\t"], "old and new mode");
table(ext, ["deleted file mode 100644", "new file mode 100755"],
  ["file mode 100644", "deleted file mode 10064", "new file mode 1006444", "new file mode 100688", "new file mode 100644 x", "x new file mode 100644", "newer file mode 100644", "deleted mode 100644", "new file mode abc", "undeleted file mode 100644"], "deleted and new file mode");
table(ext, ["similarity index 0%", "similarity index 55%", "similarity index 100%"],
  ["similarity index %", "similarity index 1000%", "similarity index 50", "similarity index 50% x", "similarity index x%", "x similarity index 50%", "similarity index -5%", "similarity index 5 0%", "similarity  index 50%", "dissimilarity index 50%", "similarity index 50%%"], "similarity index");

const rename = (l: string): string => join("diff --git a/x b/y", l);
test("rename and copy lines: both alternatives of each, and a path that must match diff --git", () => {
  for (const g of ["rename from x", "copy from x"]) accepted(join("diff --git a/x b/y", g), g);
  for (const g of ["rename to y", "copy to y"]) accepted(join("diff --git a/x b/y", g), g);
  for (const b of ["rename x", "rename from", "rename from ", "renamed from x", "rename of x", "copy of x", "copy from", "copy", "rename from y", "rename to x", "copy from y", "copy to x",
    "rename from x extra", "rename to y\t", "xrename from x", " rename from x", "rename  from x", "rename from a/x", "rename from ../x"]) refused(rename(b), b);
  refused(join("diff --git a/x b/y", "rename sideways x"));
});

const dashed = (l: string, r = "+++ b/x"): string => join(EXT, l, r);
test("--- and +++ lines: prefix, /dev/null, tab, agreement, order", () => {
  accepted(dashed("--- a/x")); accepted(dashed("--- a/x\t")); accepted(dashed("--- /dev/null"));
  accepted(join(EXT, "--- a/x", "+++ /dev/null")); accepted(join(EXT, "--- /dev/null", "+++ /dev/null"));
  for (const b of ["--- x", "--- b/x", "--- a/", "--- junk", "--- /dev/nul", "--- /dev/null x", "---a/x", "--- a/y", "--- a/x\t\t", "--- a/x y", "--- ", "---", "--- \"a/x", "--- a/x\"", "-- a/x", "x--- a/x", "--- a/../y", "--- a//x"]) refused(dashed(b), b);
  for (const b of ["+++ x", "+++ a/x", "+++ b/", "+++ junk", "+++ /dev/nul", "+++ /dev/null x", "+++b/x", "+++ b/y", "+++ b/x\t\t", "+++ ", "+++", "+++ \"b/x", "x+++ b/x", "++ b/x"]) refused(dashed("--- a/x", b), b);
  refused(join(EXT, "--- a/x", "index 1111111..2222222"), "--- must be followed by +++");
  refused(join(EXT, "+++ b/x"), "+++ without ---");
  refused(join(EXT, "--- a/x", "+++ b/x", "--- a/x", "+++ b/x"), "a second --- pair in the same section");
  refused(join(EXT, "--- a/x", "+++ b/x", "index 1111111..2222222"), "extended header after +++");
  refused(join(EXT, "--- a/x"), "ends after ---");
});

const bin = (l: string): string => join(EXT, l);
test("Binary files line: both sides, /dev/null, agreement, nothing after it", () => {
  for (const g of ["Binary files a/x and b/x differ", "Binary files /dev/null and b/x differ", "Binary files a/x and /dev/null differ"]) accepted(bin(g), g);
  for (const b of ["Binary files a/x and b/x differ junk", "Binary files a/x and b/x", "Binary files  differ", "Binary file a/x and b/x differ", "Binary files a/x b/x differ", "xBinary files a/x and b/x differ", " Binary files a/x and b/x differ",
    "Binary files a/x and b/y differ", "Binary files a/y and b/x differ", "Binary files x and b/x differ", "Binary files a/x and x differ", "Binary files a/x and b/x differ\t", "Binary files and differ", "binary files a/x and b/x differ"]) refused(bin(b), b);
  refused(join(EXT, "Binary files a/x and b/x differ", "@@ -1 +1 @@", "-a", "+b"), "hunk after Binary files");
  refused(join(EXT, "Binary files a/x and b/x differ", "index 1111111..2222222"), "header after Binary files");
  accepted(join(EXT, "Binary files a/x and b/x differ") + join("diff --git a/y b/y", "Binary files a/y and b/y differ"), "two binary sections");
});

const hunk = (l: string): string => join(EXT, "--- a/x", "+++ b/x", l, "-a", "+b");
test("@@ header: counts, optional comma part, nothing glued after the closing @@", () => {
  for (const g of ["@@ -1 +1 @@", "@@ -1,1 +1,1 @@", "@@ -1 +1 @@ function f() {", "@@ -10 +20 @@ "]) accepted(hunk(g), g);
  for (const b of ["@@ -1 +1 @@junk", "@@ -1 + @@", "@@ -1 +,1 @@", "@@ -1, +1 @@", "@@ -1 +1, @@", "@@ -1 x1 @@", "@@ -1 -1 @@", "@@ -1 +1 @", "@@ -1 +1", "@@ - +1 @@", "@@ -a +1 @@", "@@ -1,x +1 @@", "@@ -1 +1,y @@", "@@ -1 + 1 @@", "@@  -1 +1 @@", "@@ -1,2,3 +1 @@", "@@ -1 +1 @@@", "@@@ -1 -1 +1 @@@",
    "x@@ -1 +1 @@", " @@ -1 +1 @@", "@@ -1 +1 @@junk", "@ -1 +1 @@", "@@ +1 -1 @@", "@@ -1 @@", "@@ -1,2 +1 @@"]) refused(hunk(b), b);
  accepted(join(EXT, "--- a/x", "+++ b/x", "@@ -1 +1,0 @@", "-a"), "a count of 0 on the new side");
  refused(join(EXT, "@@ -1 +1 @@", "-a", "+b"), "@@ before ---/+++");
  refused(join(EXT, "index 1111111..2222222", "@@ -1 +1 @@", "-a", "+b"), "@@ in the header phase");
});

test("hunk lines are counted: too long, too short, after the end, any other first character", () => {
  const head = join(EXT, "--- a/x", "+++ b/x");
  assert.match(diffProblem(`${head}@@ -0,0 +2 @@\n-a\n+b\n+c\n`) ?? "", /counts of its header|ends inside a hunk/);
  assert.match(diffProblem(`${head}@@ -2 +0,0 @@\n-a\n-b\n+c\n`) ?? "", /counts of its header|ends inside a hunk|not a git diff line/);
  assert.match(diffProblem(`${head}@@ -1 +1 @@\n a\n b\n`) ?? "", /counts of its header|ends inside a hunk|not a git diff line/);
  assert.match(diffProblem(GOOD.replace("@@ -1,2 +1,2 @@", "@@ -1,5 +1,5 @@") + SECOND) ?? "", /counts of its header|ends inside a hunk/);
  assert.match(diffProblem(GOOD.replace("@@ -1,2 +1,2 @@", "@@ -1,5 +1,5 @@")) ?? "", /ends inside a hunk/);
  for (const t of [" SECRET context after the hunk", "+SECRET added after the hunk", "-SECRET removed after the hunk", "#SECRET"]) refused(GOOD + `${t}\n`, t);
  refused(GOOD.replace("-old", "#old"), "a hunk line starting with another character");
  accepted(GOOD.replace(" keep", "  two spaces").replace("-old", "-\tTabbed").replace("+new", "+new\r"), "context, tab and CR");
});

test("the no-newline marker is exact and valid only straight after a hunk line", () => {
  const NN = "\\ No newline at end of file";
  accepted(GOOD + `${NN}\n`);
  accepted(GOOD + SECOND + `${NN}\n`);
  for (const b of [`${NN} x`, "\\ no newline at end of file", "\\ No newline at end of fil", "\\No newline at end of file", `x${NN}`, `${NN}\t`, "\\ SECRET text"]) refused(GOOD + `${b}\n`, b);
  refused(GOOD + "diff --git a/c b/c\n" + `${NN}\n`, "marker after a section line");
  refused(GOOD + `${NN}\n${NN}\n`, "two markers");
  refused(GOOD.replace("+new\n", `+new\n\\ SECRET text\n`));
  refused(join(EXT, "--- a/x", "+++ b/x", NN), "marker before any hunk");
});

test("diff --git line: both names, a/ and b/ prefixes, anchor, a name with a space", () => {
  for (const g of ["diff --git a/x b/x", "diff --git a/x b/y", "diff --git a/my file b/my file", "diff --git a/x b/y b/z"]) accepted(join(g), g);
  for (const b of ["diff --git x y", "diff --git a/x c/x", "diff --git a/x", "diff --git a/ b/", "diff --git ", "diff --git", "xdiff --git a/x b/x", " diff --git a/x b/x", "diff --git b/x a/x", "diff --git a/x b/x\t"]) refused(join(b), b);
  refused(join("diff --git ", "--- a/x"), "empty names");
});

test("the paths of one section must agree with each other", () => {
  refused(join("diff --git a/x b/x", "--- a/y", "+++ b/x"), "--- differs");
  refused(join("diff --git a/x b/x", "--- a/x", "+++ b/y"), "+++ differs");
  refused(join("diff --git a/x b/y", "rename from y", "rename to y"), "rename from differs");
  refused(join("diff --git a/x b/y", "rename from x", "rename to x"), "rename to differs");
  accepted(join("diff --git a/x b/y", "similarity index 90%", "rename from x", "rename to y", "--- a/x", "+++ b/y", "@@ -1 +1 @@", "-a", "+b"));
  refused(join("diff --git a/x b/y", "rename from x", "rename to y", "--- a/x", "+++ b/x"), "+++ differs from the rename target");
  // a plain name with a space can be split two ways: the later lines decide, and they must agree with one split
  accepted(join("diff --git a/a b/c b/a b/c", "--- a/a b/c", "+++ b/a b/c", "@@ -1 +1 @@", "-a", "+b"));
  accepted(join("diff --git a/a b/a b/a b/a", "--- a/a b/a", "+++ b/a b/a", "@@ -1 +1 @@", "-a", "+b"));
  refused(join("diff --git a/a b/c b/a b/c", "--- a/zzz", "+++ b/zzz"), "no split agrees");
});

test("quoted forms: only git's escapes, the prefix inside the quotes, nothing else", () => {
  const q = (name: string): string => join(`diff --git "a/${name}" "b/${name}"`, `--- "a/${name}"`, `+++ "b/${name}"`, "@@ -1 +1 @@", "-a", "+b");
  for (const good of ["\\303\\251.txt", "q\\\"uote", "back\\\\slash", "tab\\there", "new\\nline", "\\a\\b\\f\\r\\v", "\\000", "\\377", "\\342\\202\\254"]) accepted(q(good), good);
  for (const bad of ["bad\\qescape", "\\400", "\\12", "\\1", "\\8", "x\\", "raw\"quote", "raw\tTab", "raw\u0001ctl", "\\018", "\\081", "\\x41", "\\u00e9"]) refused(q(bad), bad);
  refused(join(`diff --git "a/x" "b/x`, "--- a/x"), "unterminated quote");
  refused(join('diff --git "x" "y"'), "no prefix inside the quotes");
  refused(join('diff --git "b/x" "a/x"'), "prefixes swapped");
  refused(join('diff --git a/x" b/x"'), "stray quotes in plain names");
  refused(join("diff --git a/x\\y b/x\\y"), "a plain name with a backslash");
  refused(join("diff --git a/x\u0001 b/x\u0001"), "a plain name with a control character");
  assert.equal(parseDiff(q("\\303\\251.txt")).sections?.[0]?.file, "é.txt");
  assert.equal(parseDiff(q("a\\tb\\nc")).sections?.[0]?.file, "a\tb\nc");
  assert.equal(parseDiff(q("\\342\\202\\254")).sections?.[0]?.file, "€");
});

test("free text before, between and after the sections is refused", () => {
  const free = [
    "SECRET summary: I did it", "    SECRET indented", "Fixes: #3 SECRET", "Reviewed-by: x", `commit ${"c".repeat(40)}`, "Author: Mallory <m@example.com>", "Date:   Mon Dec 1 00:00:00 2026",
    "Subject: [PATCH] SECRET", `From ${"d".repeat(40)} Mon Sep 17 00:00:00 2001`, "From: x <x@example.com>", "AuthorDate: x", "Commit: x", "Merge: a b", "Signed-off-by: x", "Co-authored-by: x",
    "SECRETonewordwithnospaces", "", " ", "+SECRET", "-SECRET", "@SECRET", "\\ SECRET", "index SECRET", "--- SECRET", "new file mode SECRET", "GIT binary patch", "literal 3", "delta 3",
  ];
  for (const t of free) {
    for (const [where, d] of [["before", `${t}\n${GOOD}`], ["between", GOOD + `${t}\n` + SECOND], ["after", GOOD + SECOND + `${t}\n`], ["after the last section", `${GOOD}${t}\n`]] as const) refused(d, `${where}: ${t}`);
    refused(join(EXT, "Binary files a/x and b/x differ", t), `after a Binary files line: ${t}`);
    refused(join(EXT, "index 1111111..2222222", t), `in the header: ${t}`);
  }
});

test("the diff must start with diff --git, end with a newline and stay in one piece", () => {
  accepted(GOOD); accepted(GOOD + SECOND);
  assert.match(diffProblem(GOOD.trimEnd()) ?? "", /newline/);
  assert.match(diffProblem("hello\n") ?? "", /must start with/);
  assert.match(diffProblem("diff --git a/x b/x\n--- a/x\nSECRET\n") ?? "", /followed by/);
  refused(GOOD + "\n", "a blank line after the diff");
  refused("\n" + GOOD, "a blank line before the diff");
  refused(GOOD.replace("--- a/x\n+++ b/x\n", "--- a/x\n\n+++ b/x\n"), "a blank line between ---  and +++");
  refused("diff --cc x\nindex 1111111,2222222..3333333\n");
  refused(GOOD.replace("@@ -1,2 +1,2 @@", "@@@ -1,2 -1,2 +1,2 @@@"));
});

test("a binary patch is refused wherever it appears", () => {
  for (const line of ["GIT binary patch", "literal 12", "delta 12"]) refused(join(EXT, "index 1111111..2222222", line), line);
  assert.match(diffProblem(join(EXT, "GIT binary patch", "literal 3", "AAAAA")) ?? "", /binary patch .* not supported/);
});

test("every hunk line kind is counted on its own side", () => {
  const head = join(EXT, "--- a/x", "+++ b/x");
  const NEXT = SECOND;
  // a line of the wrong kind for the side that is used up
  for (const [header, line] of [["@@ -0,0 +1 @@", " a"], ["@@ -0,0 +1 @@", "-a"], ["@@ -1 +0,0 @@", " a"], ["@@ -1 +0,0 @@", "+a"], ["@@ -1 +1 @@", "+a\n+b"], ["@@ -1 +1 @@", "-a\n-b"]] as const) {
    assert.match(diffProblem(`${head}${header}\n${line}\n`) ?? "", /counts of its header|ends inside a hunk/, `${header} ${line}`);
  }
  // a hunk with one side not yet used up, followed by something else
  for (const header of ["@@ -0,0 +1 @@", "@@ -1 +0,0 @@", "@@ -1,2 +1,2 @@"]) assert.match(diffProblem(`${head}${header}\n` + NEXT) ?? "", /counts of its header|ends inside a hunk|not a git diff line/, header);
  assert.match(diffProblem(`${head}@@ -0,0 +1 @@\n` + NEXT) ?? "", /counts of its header|ends inside a hunk/);
  assert.match(diffProblem(`${head}@@ -1 +0,0 @@\n` + NEXT) ?? "", /counts of its header|ends inside a hunk/);
  accepted(`${head}@@ -1 +0,0 @@\n-a\n` + NEXT);
  accepted(`${head}@@ -0,0 +1 @@\n+a\n` + NEXT);
  accepted(`${head}@@ -1 +1 @@\n a\n` + NEXT, "a context line counts on both sides");
});

test("sections: one per file, decoded name after the change, exact text", () => {
  const r = parseDiff(GOOD + SECOND);
  assert.deepEqual(r.sections?.map((x) => x.file), ["x", "b.txt"]);
  assert.deepEqual(r.sections?.map((x) => x.text), [GOOD, SECOND]);
  const ren = join("diff --git a/old.txt b/new.txt", "similarity index 100%", "rename from old.txt", "rename to new.txt");
  assert.equal(parseDiff(ren).sections?.[0]?.file, "new.txt", "the name after the change");
  assert.equal(parseDiff(GOOD).sections?.length, 1, "no empty section in front");
});

test("diff --git never names /dev/null", () => {
  refused(join("diff --git /dev/null b/x"));
  refused(join("diff --git a/x /dev/null"));
  refused(join("diff --git a/x b/x", "--- /dev/null", "+++ b/x", "diff --git /dev/null /dev/null"));
});

test("quoted names: unterminated, raw control characters (NUL, 0x1f, DEL) and raw non-ASCII", () => {
  const q = (name: string): string => join(`diff --git "a/${name}" "b/${name}"`);
  refused(join('diff --git "a/x" "b/xy'), "unterminated quote on the right");
  refused(join('diff --git "a/xy "b/x"'), "unterminated quote on the left");
  for (const c of ["\u0000", "\u001f", "\u007f", "\u0008"]) { refused(q(`a${c}b`), `raw ${c.charCodeAt(0)} in quotes`); refused(join(`diff --git a/a${c}b b/a${c}b`), `raw ${c.charCodeAt(0)} in a plain name`); }
  assert.equal(parseDiff(q("tab\\t é € 😀")).sections?.[0]?.file, "tab\t é € 😀");
  assert.equal(parseDiff(join("diff --git a/é.txt b/é.txt")).sections?.[0]?.file, "é.txt");
  refused(join('diff --git "a/" "b/"'), "an empty name inside the quotes");
  refused(join("diff --git a/x b/x", "rename from \""), "a lone quote as a path");
});

test("a count after the comma in an @@ header must be digits", () => {
  const head = join(EXT, "--- a/x", "+++ b/x");
  refused(`${head}@@ -0, +1 @@\n+a\n`, "empty old count");
  refused(`${head}@@ -0,0 +1, @@\n` + SECOND, "empty new count");
  accepted(`${head}@@ -0,0 +1 @@\n+a\n`);
});
