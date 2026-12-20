import assert from "node:assert/strict";
import { test } from "node:test";
import { diffProblem, parseDiff } from "./diff-lines.ts";

// One test per rule of diff-lines.ts and diff-paths.ts (L24): each good form is accepted and each near miss is
// refused, so removing or loosening any single bound, prefix, alternative or anchor turns a test red.
const join = (...l: string[]): string => `${l.join("\n")}\n`;
const accepted = (d: string, why = ""): void => assert.equal(diffProblem(d), undefined, `${why} ${JSON.stringify(d)}`);
const refused = (d: string, why = ""): void => assert.notEqual(diffProblem(d), undefined, `${why} ${JSON.stringify(d)}`);

const EXT = "diff --git a/x b/x";
const IDX = "index 1111111..2222222 100644";
const modes = (head: string): string => join(head, "old mode 100644", "new mode 100755");
const HUNK1 = ["@@ -1 +1 @@", "-a", "+b"];
const TEXT = ["--- a/x", "+++ b/x", ...HUNK1];
const GOOD = join(EXT, "index 1111111..2222222 100644", "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", " keep", "-old", "+new");
const SECOND = join("diff --git a/b.txt b/b.txt", "new file mode 100644", "index 0000000..3333333", "--- /dev/null", "+++ b/b.txt", "@@ -0,0 +1 @@", "+b");

function table(context: (line: string) => string, good: string[], bad: string[], name: string): void {
  test(`${name}: good forms load, every near miss is refused`, () => {
    for (const g of good) accepted(context(g), `good ${g}`);
    for (const b of bad) refused(context(b), `bad ${b}`);
  });
}
const ext = (l: string): string => join(EXT, l, ...TEXT);
const hash = (n: number): string => "a".repeat(n);

table(ext, ["index 1234..abcd", `index ${hash(64)}..${hash(64)}`, "index 1234..abcd 100644", "index 0a1b..9f8e 100755"],
  ["index 123..abcd", "index 1234..abc", `index ${hash(65)}..abcd`, `index abcd..${hash(65)}`, "index 1234..abcd 10064", "index 1234..abcd 1006444", "index 1234..abcd 100648",
    "index 1234..abcd x", "index 1234..abcd 100644 x", "index 1234 abcd", "index 1234.abcd", "index 1234...abcd", "index 1234..ABCD", "index 12AB..abcd", "index 1234xxabcd", "index 1234.xabcd", "index 1234x.abcd", "index 12g4..abcd", "index 12g4..abcd", "x index 1234..abcd", " index 1234..abcd", "index 1234..abcd\t", "index  1234..abcd", "indexed 1234..abcd"], "index line");
const withModes = (first: boolean) => (l: string): string => join(EXT, ...(first ? [l, "new mode 100755"] : ["old mode 100644", l]), IDX, ...TEXT);
table(withModes(true), ["old mode 100644", "old mode 100755"],
  ["mode 100644", "old mode 10064", "old mode 1006444", "old mode 100648", "old mode 100644 x", "x old mode 100644", "older mode 100644", "old mode abcdef", "old  mode 100644", "new mode", "newer mode 100644", "old mode 100644\t"],"old mode line");
table(withModes(false), ["new mode 100755", "new mode 100644"],
  ["mode 100644", "old mode 10064", "old mode 1006444", "old mode 100648", "old mode 100644 x", "x old mode 100644", "older mode 100644", "old mode abcdef", "old  mode 100644", "new mode", "newer mode 100644", "old mode 100644\t"],"new mode line");
table((l) => join(EXT, l, IDX, ...TEXT), ["deleted file mode 100644", "new file mode 100755"],
  ["file mode 100644", "deleted file mode 10064", "new file mode 1006444", "new file mode 100688", "new file mode 100644 x", "x new file mode 100644", "newer file mode 100644", "deleted mode 100644", "new file mode abc", "undeleted file mode 100644"],"deleted and new file mode");
table((l) => join("diff --git a/x b/y", l, "rename from x", "rename to y", IDX, "--- a/x", "+++ b/y", "@@ -1 +1 @@", "-a", "+b"), ["similarity index 0%", "similarity index 55%", "similarity index 100%"],
  ["similarity index %", "similarity index 1000%", "similarity index 50", "similarity index 50% x", "similarity index 100% x", "similarity index 100%%", "x similarity index 100%", " similarity index 100%", "similarity index 1000%", "similarity index x%", "x similarity index 50%", "similarity index -5%", "similarity index 5 0%", "similarity  index 50%", "dissimilarity index 50%", "similarity index 50%%"],"similarity index");

const rename = (l: string): string => join("diff --git a/x b/y", l);
const move = (kind: "rename" | "copy", from: string, to: string, head = "diff --git a/x b/y"): string => join(head, "similarity index 100%", `${kind} from ${from}`, `${kind} to ${to}`);
test("rename and copy lines: both kinds, both sides, and the names must match diff --git", () => {
  accepted(move("rename", "x", "y"), "rename");
  accepted(move("copy", "x", "y"), "copy");
  for (const [bad, why] of [
    [join("diff --git a/x b/y", "similarity index 100%", "rename from x"), "from without to"], [join("diff --git a/x b/y", "similarity index 100%", "rename to y"), "to without from"],
    [join("diff --git a/x b/y", "similarity index 100%", "copy from x"), "copy from without to"], [join("diff --git a/x b/y", "similarity index 100%", "copy to y"), "copy to without from"],
    [join("diff --git a/x b/y", "similarity index 100%", "rename from x", "copy to y"), "mixed kinds"], [join("diff --git a/x b/y", "similarity index 100%", "copy from x", "rename to y"), "mixed kinds the other way"],
    [join("diff --git a/x b/y", "similarity index 100%", "rename from x", "rename to y", "rename to y"), "repeated to"], [join("diff --git a/x b/y", "similarity index 100%", "rename from x", "rename from x", "rename to y"), "repeated from"],
    [move("rename", "y", "y"), "from does not match"], [move("rename", "x", "x"), "to does not match"], [move("rename", "y", "x"), "swapped"],
    [move("rename", "x", "y", "diff --git a/x b/x"), "header names are equal but the lines say rename"],
    [join("diff --git a/x b/y", "similarity index 100%"), "different names with no rename or copy line"],
  ] as const) refused(bad, why);
  for (const b of ["rename x", "rename from", "rename from ", "renamed from x", "rename of x", "copy of x", "copy from", "copy", "rename from x extra", "rename to y\t", "xrename from x", " rename from x", "rename  from x", "rename from a/x", "rename from ../x", "rename sideways x"]) {
    refused(join("diff --git a/x b/y", "similarity index 100%", "rename from x", "rename to y", b), `extra ${b}`);
    refused(join("diff --git a/x b/y", "similarity index 100%", b, "rename to y"), `first ${b}`);
  }
});

test("F1: \\r, U+2028 and U+2029 in a line that holds free text are refused, in every line kind that matches with a wildcard", () => {
  for (const sep of ["\r", "\u2028", "\u2029"]) {
    refused(join("diff --git a/x b/y", "similarity index 100%", "rename from x", `rename to y${sep}free text`), `rename to + ${JSON.stringify(sep)}`);
    refused(join("diff --git a/x b/y", `rename from x${sep}free text`, "rename to y"), `rename from + ${JSON.stringify(sep)}`);
    refused(join("diff --git a/x b/y", "similarity index 100%", "copy from x", `copy to y${sep}free text`), `copy to + ${JSON.stringify(sep)}`);
    refused(join(EXT, IDX, `Binary files a/x and b/x differ${sep}free text`), `Binary files after differ + ${JSON.stringify(sep)}`);
    refused(join(EXT, IDX, `Binary files a/x${sep}free and b/x differ`), `Binary files inside + ${JSON.stringify(sep)}`);
    for (const line of [`index 1111111..2222222 100644${sep}free`, `old mode 100644${sep}free`, `new file mode 100644${sep}free`, `similarity index 90%${sep}free`]) refused(ext(line), line);
    refused(join(EXT, IDX, `--- a/x${sep}free`, "+++ b/x", ...HUNK1), "--- line");
    refused(join(EXT, IDX, "--- a/x", `+++ b/x${sep}free`, ...HUNK1), "+++ line");
    refused(join(EXT, `diff --git a/x b/x${sep}free`), "diff --git line");
  }
  // a plain name with U+2028 or U+2029 is valid git output with core.quotePath=false: accepted, and shown quoted
  for (const sep of ["\u2028", "\u2029"]) {
    const d = join(`diff --git a/a${sep}b b/a${sep}b`, "similarity index 100%", `rename from a${sep}b`, `rename to c${sep}d`);
    assert.notEqual(diffProblem(d), undefined, "the names differ from the header");
    const ok2 = join(`diff --git a/a${sep}b b/c${sep}d`, "similarity index 100%", `rename from a${sep}b`, `rename to c${sep}d`);
    accepted(ok2);
    assert.equal(parseDiff(ok2).sections?.[0]?.file, `"c\\${sep === "\u2028" ? "342\\200\\250" : "342\\200\\251"}d"`);
  }
});

test("F1: the text after the closing @@ is free text: U+2028 and U+2029 pass, a carriage return does not", () => {
  const head = join(EXT, IDX, "--- a/x", "+++ b/x");
  for (const ctx of ["function f() {", "a\u2028b", "a\u2029b", "\u2028", "\u2029"]) accepted(`${head}@@ -1 +1 @@ ${ctx}\n-a\n+b\n`, ctx);
  for (const ctx of ["function f() {\r", "x\rfree text", "\r", "a\r\u2028b"]) refused(`${head}@@ -1 +1 @@ ${ctx}\n-a\n+b\n`, ctx);
  refused(`${head}@@ -1 +1 @@\r\n-a\n+b\n`, "\\r directly after the closing @@");
  refused(`${head}@@ -1 +1 @@x\n-a\n+b\n`, "no space");
});

test("F2: a no-newline marker is refused as the first line of a new hunk after a complete hunk", () => {
  const NN = "\\ No newline at end of file";
  refused(GOOD + `@@ -1 +1 @@\n${NN}\n-a\n+b\n`, "marker first in the second hunk");
  accepted(GOOD + `@@ -1 +1 @@\n-a\n${NN}\n+b\n`, "marker after a hunk line of the second hunk");
  refused(GOOD + `@@ -1 +1 @@\n${NN}\n-a\n+b\n${NN}\n`);
});

test("F3: without rename or copy lines both names are equal and the split is unique by length", () => {
  accepted(join("diff --git a/x b/y.txt b/x b/y.txt", "old mode 100644", "new mode 100755"));
  assert.equal(parseDiff(join("diff --git a/x b/y.txt b/x b/y.txt", "old mode 100644", "new mode 100755")).sections?.[0]?.file, "x b/y.txt");
  assert.equal(parseDiff(join("diff --git a/a b/c b/a b/c", "new file mode 100644", "index 0000000..3333333", "--- /dev/null", "+++ b/a b/c", "@@ -0,0 +1 @@", "+b")).sections?.[0]?.file, "a b/c");
  assert.equal(parseDiff(join("diff --git a/x b/y.txt b/x b/y.txt", "new file mode 100644", "index 0000000..3333333")).sections?.[0]?.file, "x b/y.txt", "an empty file added");
  assert.equal(parseDiff(join("diff --git a/x b/y.txt b/x b/y.txt", IDX, "Binary files a/x b/y.txt and b/x b/y.txt differ")).sections?.[0]?.file, "x b/y.txt", "binary");
  refused(join("diff --git a/x b/y.txt b/x b/z.txt", "old mode 100644", "new mode 100755"), "unequal names without a rename");
  // the rename lines of one section never leak into the next
  accepted(move("rename", "x", "y") + join("diff --git a/x b/x", "old mode 100644", "new mode 100755"), "a rename, then a mode change");
  accepted(move("rename", "x", "y") + move("rename", "p", "q", "diff --git a/p b/q"), "two renames");
  refused(move("rename", "x", "y") + join("diff --git a/p b/q", "old mode 100644"), "the second section has different names and no lines");
  // rename or copy with names that hold ' b/': the lines decide, the header must agree
  const r = move("rename", "x b/y.txt", "p b/q.txt", "diff --git a/x b/y.txt b/p b/q.txt");
  assert.equal(parseDiff(r).sections?.[0]?.file, "p b/q.txt");
  refused(move("rename", "x b/y.txt", "p b/q.txt", "diff --git a/x b/y.txt b/p b/z.txt"), "header does not match the lines");
  // names that can be split two ways in the header are resolved by the lines, never guessed
  assert.equal(parseDiff(move("copy", "a b/c", "a b/c b/c", "diff --git a/a b/c b/a b/c b/c")).sections?.[0]?.file, "a b/c b/c");
});

test("M1: a name shown in a list is one line, quoted when it holds control or hidden characters or invalid UTF-8", () => {
  const sec = (token: string): string | undefined => parseDiff(join(`diff --git "a/${token}" "b/${token}"`, "old mode 100644", "new mode 100755")).sections?.[0]?.file;
  assert.equal(sec("plain.txt"), "plain.txt");
  assert.equal(sec("\\303\\251.txt"), '"\\303\\251.txt"', "a non-ASCII name is shown quoted (#102)");
  assert.equal(sec("two\\nlines"), '"two\\nlines"');
  assert.equal(sec("tab\\there"), '"tab\\there"');
  assert.equal(sec("fake\\nentry.ts"), '"fake\\nentry.ts"');
  assert.equal(sec("\\342\\200\\250x"), '"\\342\\200\\250x"', "U+2028");
  assert.equal(sec("\\302\\205x"), '"\\302\\205x"', "U+0085, a C1 control");
  assert.equal(sec("\\342\\200\\256x"), '"\\342\\200\\256x"', "a bidi override");
  assert.equal(sec("\\377"), '"\\377"', "invalid UTF-8");
  assert.notEqual(sec("\\377"), sec("\\376"), "two invalid names never look the same");
  assert.equal(sec("q\\\"uote"), '"q\\"uote"', "a quote or backslash is always shown quoted");
  // each escape and each control character, spelled exactly
  for (const [token, label] of [["\\a", '"\\a"'], ["\\b", '"\\b"'], ["\\f", '"\\f"'], ["\\v", '"\\v"'], ["\\r", '"\\r"'], ["\\001", '"\\001"'], ["\\037", '"\\037"'], ["\\177", '"\\177"'],
    ["q\\\"\\t", '"q\\"\\t"'], ["b\\\\\\t", '"b\\\\\\t"'], ["\\342\\200\\251x", '"\\342\\200\\251x"'], ["\\357\\273\\277x", '"\\357\\273\\277x"'], ["é\\n", '"\\303\\251\\n"']] as const) assert.equal(sec(token), label, token);
  for (const t of ["two\\nlines", "\\377", "\\342\\200\\250x", "a\\rb", "a\\001b"]) assert.ok(!/[\n\r\u2028\u2029]/.test(sec(t) ?? "\n"), t);
  // two invalid names do not agree with each other, even though both decode to U+FFFD
  refused(join('diff --git "a/\\377" "b/\\377"', '--- "a/\\376"', '+++ "b/\\377"'), "--- names a different byte");
  refused(join('diff --git "a/\\377" "b/\\376"', "old mode 100644", "new mode 100755"), "header names differ only in an invalid byte");
});
const dashed = (l: string, r = "+++ b/x"): string => join(EXT, IDX, l, r, ...HUNK1);
test("--- and +++ lines: prefix, /dev/null, tab, agreement, order", () => {
  accepted(dashed("--- a/x")); accepted(dashed("--- a/x\t")); accepted(dashed("--- /dev/null"));
  accepted(join(EXT, IDX, "--- a/x", "+++ /dev/null", ...HUNK1)); accepted(join(EXT, IDX, "--- /dev/null", "+++ /dev/null", ...HUNK1));
  for (const b of ["--- x", "--- b/x", "--- a/", "--- junk", "--- /dev/nul", "--- /dev/null x", "---a/x", "--- a/y", "--- a/x\t\t", "--- a/x y", "--- ", "---", "--- \"a/x", "--- a/x\"", "-- a/x", "x--- a/x", "--- a/../y", "--- a//x"]) refused(dashed(b), b);
  for (const b of ["+++ x", "+++ a/x", "+++ b/", "+++ junk", "+++ /dev/nul", "+++ /dev/null x", "+++b/x", "+++ b/y", "+++ b/x\t\t", "+++ ", "+++", "+++ \"b/x", "x+++ b/x", "++ b/x"]) refused(dashed("--- a/x", b), b);
  refused(join(EXT, IDX, "--- a/x", "index 1111111..2222222"), "--- must be followed by +++");
  refused(join(EXT, IDX, "+++ b/x"), "+++ without ---");
  refused(join(EXT, IDX, "--- a/x", "+++ b/x", "--- a/x", "+++ b/x"), "a second --- pair in the same section");
  refused(join(EXT, IDX, "--- a/x", "+++ b/x", "index 1111111..2222222"), "extended header after +++");
  refused(join(EXT, IDX, "--- a/x"), "ends after ---");
});

const bin = (l: string): string => join(EXT, IDX, l);
test("Binary files line: both sides, /dev/null, agreement, nothing after it", () => {
  for (const g of ["Binary files a/x and b/x differ", "Binary files /dev/null and b/x differ", "Binary files a/x and /dev/null differ"]) accepted(bin(g), g);
  for (const b of ["Binary files a/x and b/x differ junk", "Binary files a/x and b/x", "Binary files  differ", "Binary file a/x and b/x differ", "Binary files a/x b/x differ", "xBinary files a/x and b/x differ", " Binary files a/x and b/x differ",
    "Binary files a/x and b/y differ", "Binary files a/y and b/x differ", "Binary files x and b/x differ", "Binary files a/x and x differ", "Binary files a/x and b/x differ\t", "Binary files and differ", "binary files a/x and b/x differ"]) refused(bin(b), b);
  refused(join(EXT, IDX, "Binary files a/x and b/x differ", "@@ -1 +1 @@", "-a", "+b"), "hunk after Binary files");
  refused(join(EXT, IDX, "Binary files a/x and b/x differ", "index 1111111..2222222"), "header after Binary files");
  accepted(join(EXT, IDX, "Binary files a/x and b/x differ") + join("diff --git a/y b/y", IDX, "Binary files a/y and b/y differ"), "two binary sections");
});

const hunk = (l: string): string => join(EXT, IDX, "--- a/x", "+++ b/x", l, "-a", "+b");
test("@@ header: counts, optional comma part, nothing glued after the closing @@", () => {
  for (const g of ["@@ -1 +1 @@", "@@ -1,1 +1,1 @@", "@@ -1 +1 @@ function f() {", "@@ -10 +20 @@ "]) accepted(hunk(g), g);
  for (const b of ["@@ -1 +1 @@junk", "@@ -1 + @@", "@@ -1 +,1 @@", "@@ -1, +1 @@", "@@ -1 +1, @@", "@@ -1 x1 @@", "@@ -1 -1 @@", "@@ -1 +1 @", "@@ -1 +1", "@@ - +1 @@", "@@ -a +1 @@", "@@ -1,x +1 @@", "@@ -1 +1,y @@", "@@ -1 + 1 @@", "@@  -1 +1 @@", "@@ -1,2,3 +1 @@", "@@ -1 +1 @@@", "@@@ -1 -1 +1 @@@",
    "x@@ -1 +1 @@", " @@ -1 +1 @@", "@@ -1 +1 @@junk", "@ -1 +1 @@", "@@ +1 -1 @@", "@@ -1 @@", "@@ -1,2 +1 @@"]) refused(hunk(b), b);
  accepted(join(EXT, IDX, "--- a/x", "+++ b/x", "@@ -1 +1,0 @@", "-a"), "a count of 0 on the new side");
  refused(join(EXT, IDX, "@@ -1 +1 @@", "-a", "+b"), "@@ before ---/+++");
  refused(join(EXT, "index 1111111..2222222", "@@ -1 +1 @@", "-a", "+b"), "@@ in the header phase");
});

test("hunk lines are counted: too long, too short, after the end, any other first character", () => {
  const head = join(EXT, IDX, "--- a/x", "+++ b/x");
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
  refused(join(EXT, IDX, "--- a/x", "+++ b/x", NN), "marker before any hunk");
});

test("diff --git line: both names, a/ and b/ prefixes, anchor, a name with a space", () => {
  for (const g of ["diff --git a/x b/x", "diff --git a/my file b/my file", "diff --git a/a b/c b/a b/c"]) accepted(modes(g), g);
  refused(modes("diff --git a/x b/y"), "names differ with no rename line");
  refused(modes("diff --git a/x b/y b/z"), "names differ");
  for (const b of ["diff --git x y", "diff --git a/x c/x", "diff --git a/x", "diff --git a/ b/", "diff --git ", "diff --git", "xdiff --git a/x b/x", " diff --git a/x b/x", "diff --git b/x a/x", "diff --git a/x b/x\t"]) refused(modes(b), b);
  refused(modes("diff --git "), "empty names");
});

test("the paths of one section must agree with each other", () => {
  refused(join("diff --git a/x b/x", IDX, "--- a/y", "+++ b/x", ...HUNK1), "--- differs");
  refused(join("diff --git a/x b/x", IDX, "--- a/x", "+++ b/y", ...HUNK1), "+++ differs");
  refused(join("diff --git a/x b/y", "similarity index 100%", "rename from y", "rename to y"), "rename from differs");
  refused(join("diff --git a/x b/y", "similarity index 100%", "rename from x", "rename to x"), "rename to differs");
  accepted(join("diff --git a/x b/y", "similarity index 90%", "rename from x", "rename to y", IDX, "--- a/x", "+++ b/y", ...HUNK1));
  refused(join("diff --git a/x b/y", "similarity index 90%", "rename from x", "rename to y", IDX, "--- a/x", "+++ b/x", ...HUNK1), "+++ differs from the rename target");
  // a plain name with a space can be split two ways: the later lines decide, and they must agree with one split
  accepted(join("diff --git a/a b/c b/a b/c", IDX, "--- a/a b/c", "+++ b/a b/c", ...HUNK1));
  accepted(join("diff --git a/a b/a b/a b/a", IDX, "--- a/a b/a", "+++ b/a b/a", ...HUNK1));
  refused(join("diff --git a/a b/c b/a b/c", IDX, "--- a/zzz", "+++ b/zzz", ...HUNK1), "no split agrees");
});

test("quoted forms: only git's escapes, the prefix inside the quotes, nothing else", () => {
  const q = (name: string): string => join(`diff --git "a/${name}" "b/${name}"`, IDX, `--- "a/${name}"`, `+++ "b/${name}"`, ...HUNK1);
  for (const good of ["\\303\\251.txt", "q\\\"uote", "back\\\\slash", "tab\\there", "new\\nline", "\\a\\b\\f\\r\\v", "\\000", "\\377", "\\342\\202\\254"]) accepted(q(good), good);
  for (const bad of ["bad\\qescape", "\\400", "\\12", "\\1", "\\8", "x\\", "raw\"quote", "raw\tTab", "raw\u0001ctl", "\\018", "\\081", "\\x41", "\\u00e9"]) refused(q(bad), bad);
  refused(modes(`diff --git "a/x" "b/x`), "unterminated quote");
  refused(modes('diff --git "x" "y"'), "no prefix inside the quotes");
  refused(modes('diff --git "b/x" "a/x"'), "prefixes swapped");
  refused(modes('diff --git a/x" b/x"'), "stray quotes in plain names");
  refused(modes("diff --git a/x\\y b/x\\y"), "a plain name with a backslash");
  refused(modes("diff --git a/x\u0001 b/x\u0001"), "a plain name with a control character");
  assert.equal(parseDiff(q("\\303\\251.txt")).sections?.[0]?.file, '"\\303\\251.txt"');
  assert.equal(parseDiff(q("a\\tb\\nc")).sections?.[0]?.file, '"a\\tb\\nc"', "shown quoted: one line");
  assert.equal(parseDiff(q("\\342\\202\\254")).sections?.[0]?.file, '"\\342\\202\\254"');
});

test("free text before, between and after the sections is refused", () => {
  const free = [
    "SECRET summary: I did it", "    SECRET indented", "Fixes: #3 SECRET", "Reviewed-by: x", `commit ${"c".repeat(40)}`, "Author: Mallory <m@example.com>", "Date:   Mon Dec 1 00:00:00 2026",
    "Subject: [PATCH] SECRET", `From ${"d".repeat(40)} Mon Sep 17 00:00:00 2001`, "From: x <x@example.com>", "AuthorDate: x", "Commit: x", "Merge: a b", "Signed-off-by: x", "Co-authored-by: x",
    "SECRETonewordwithnospaces", "", " ", "+SECRET", "-SECRET", "@SECRET", "\\ SECRET", "index SECRET", "--- SECRET", "new file mode SECRET", "GIT binary patch", "literal 3", "delta 3",
  ];
  for (const t of free) {
    for (const [where, d] of [["before", `${t}\n${GOOD}`], ["between", GOOD + `${t}\n` + SECOND], ["after", GOOD + SECOND + `${t}\n`], ["after the last section", `${GOOD}${t}\n`]] as const) refused(d, `${where}: ${t}`);
    refused(join(EXT, IDX, "Binary files a/x and b/x differ", t), `after a Binary files line: ${t}`);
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
  const head = join(EXT, IDX, "--- a/x", "+++ b/x");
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
  const q = (name: string): string => modes(`diff --git "a/${name}" "b/${name}"`);
  refused(modes('diff --git "a/x" "b/xy'), "unterminated quote on the right");
  refused(modes('diff --git "a/xy "b/x"'), "unterminated quote on the left");
  for (const c of ["\u0000", "\u001f", "\u007f", "\u0008"]) { refused(q(`a${c}b`), `raw ${c.charCodeAt(0)} in quotes`); refused(modes(`diff --git a/a${c}b b/a${c}b`), `raw ${c.charCodeAt(0)} in a plain name`); }
  assert.equal(parseDiff(q("tab\\t é € 😀")).sections?.[0]?.file, '"tab\\t \\303\\251 \\342\\202\\254 \\360\\237\\230\\200"', "a name with a tab is shown quoted, bytes as octal");
  assert.equal(parseDiff(modes("diff --git a/é.txt b/é.txt")).sections?.[0]?.file, '"\\303\\251.txt"', "a non-ASCII name is shown quoted (decision 2 of #102)");
  refused(modes('diff --git "a/" "b/"'), "an empty name inside the quotes");
  refused(join("diff --git a/x b/y", "similarity index 100%", "rename from x", "rename to \""), "a lone quote as a path");
});

test("a count after the comma in an @@ header must be digits", () => {
  const head = join(EXT, IDX, "--- a/x", "+++ b/x");
  refused(`${head}@@ -0, +1 @@\n+a\n`, "empty old count");
  refused(`${head}@@ -0,0 +1, @@\n` + SECOND, "empty new count");
  accepted(`${head}@@ -0,0 +1 @@\n+a\n`);
});

// B1: a refusal made while a section or a hunk closes must never let the next section through, nor vanish in the last one.
const CLOSING_REFUSALS: [string, string][] = [
  ["names differ, no rename line", join("diff --git a/x b/y", "index 1234567..89abcde 100644")],
  ["--- names another file than the header", join(EXT, IDX, "--- a/y", "+++ b/x")],
  ["+++ names another file than the header", join(EXT, IDX, "--- a/x", "+++ b/y")],
  ["rename from without its to", join("diff --git a/x b/y", "similarity index 100%", "rename from x")],
  ["rename to without its from", join("diff --git a/x b/y", "similarity index 100%", "rename to y")],
  ["rename lines that do not match the header", join("diff --git a/x b/y", "similarity index 100%", "rename from p", "rename to y")],
  ["copy lines that do not match the header", join("diff --git a/x b/y", "similarity index 100%", "copy from x", "copy to q")],
  ["Binary files naming another file", join(EXT, IDX, "Binary files a/y and b/y differ")],
  ["a --- line with no +++ line", join(EXT, IDX, "--- a/x")],
  ["a hunk that is not finished", join(EXT, IDX, "--- a/x", "+++ b/x", "@@ -1,3 +1,3 @@", " keep")],
  ["a hunk that is cut after its first line", join(EXT, IDX, "--- a/x", "+++ b/x", "@@ -1,2 +1,2 @@", "-old")],
  ["a header that names no a/ and b/ path", join("diff --git x y")],
  ["a binary patch", join(EXT, "GIT binary patch", "literal 1")],
];
test("B1: every refusal while a section closes is reported when a valid section follows it", () => {
  for (const [why, bad] of CLOSING_REFUSALS) {
    refused(bad + SECOND, `${why}, then a valid section`);
    refused(GOOD + bad + SECOND, `${why}, in the middle`);
    refused(GOOD + bad, `${why}, in the last section`);
    refused(bad, `${why}, alone`);
  }
  accepted(GOOD + SECOND, "the control: two valid sections");
});

test("B1: parseDiff never returns fewer sections than there are diff --git headers", () => {
  const two = parseDiff(GOOD + SECOND);
  assert.deepEqual(two.sections?.map((x) => x.file), ["x", "b.txt"]);
  for (const [why, bad] of CLOSING_REFUSALS) assert.equal(parseDiff(bad + SECOND).sections, undefined, why);
});
