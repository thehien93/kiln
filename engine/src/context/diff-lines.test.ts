import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diffProblem } from "./diff-lines.ts";

const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

/** A throwaway repo in a temp directory (never the global git config). Returns the diff of the second commit. */
function realDiff(setup: (dir: string) => void, change: (dir: string) => void, flags: string[] = ["--binary", "--full-index"]): string {
  const dir = mkdtempSync(join(tmpdir(), "kiln-diff-"));
  try {
    const git = (...a: string[]): string => execFileSync("git", [...ID, ...a], { cwd: dir, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: dir } });
    git("init", "-q", "-b", "main");
    setup(dir);
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    change(dir);
    git("add", "-A");
    git("commit", "-q", "-m", "SECRET commit message");
    return git("diff", ...flags, "HEAD~1", "HEAD");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const w = (dir: string, f: string, c: string | Buffer): void => writeFileSync(join(dir, f), c);
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");
const ok = (d: string): void => assert.equal(diffProblem(d), undefined, d.slice(0, 300));

test("every kind of real git diff is accepted", () => {
  const cases: [string, string][] = [
    ["modify with context", realDiff((d) => w(d, "a.txt", lines(30)), (d) => w(d, "a.txt", lines(30).replace("line 15\n", "changed\nextra\n")))],
    ["two hunks", realDiff((d) => w(d, "a.txt", lines(60)), (d) => w(d, "a.txt", lines(60).replace("line 2\n", "x\n").replace("line 55\n", "y\n")))],
    ["new file", realDiff((d) => w(d, "k", "k"), (d) => w(d, "new.txt", "hello\n"))],
    ["deleted file", realDiff((d) => w(d, "gone.txt", "bye\n"), (d) => unlinkSync(join(d, "gone.txt")))],
    ["empty new file", realDiff((d) => w(d, "k", "k"), (d) => w(d, "empty.txt", ""))],
    ["no newline at end of file", realDiff((d) => w(d, "a.txt", "a\nb"), (d) => w(d, "a.txt", "a\nc"))],
    ["rename (similarity index, rename from/to)", realDiff((d) => w(d, "old.txt", lines(20)), (d) => renameSync(join(d, "old.txt"), join(d, "new.txt")), ["-M", "--full-index"])],
    ["copy (copy from/to)", realDiff((d) => w(d, "src.txt", lines(20)), (d) => { copyFileSync(join(d, "src.txt"), join(d, "dup.txt")); w(d, "src.txt", lines(20) + "more\n"); }, ["-C", "--find-copies-harder", "--full-index"])],
    ["mode change (old mode, new mode)", realDiff((d) => w(d, "run.sh", "echo\n"), (d) => chmodSync(join(d, "run.sh"), 0o755))],
    ["new file mode and deleted file mode with short index", realDiff((d) => w(d, "x", "x\n"), (d) => w(d, "y", "y\n"), [])],
    ["Binary files differ (no --binary)", realDiff((d) => w(d, "b.bin", Buffer.from([0, 1, 2, 3])), (d) => w(d, "b.bin", Buffer.from([0, 9, 2, 3])), [])],
    ["GIT binary patch, literal", realDiff((d) => w(d, "k", "k"), (d) => w(d, "b.bin", Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) % 256))))],
    ["GIT binary patch, delta", realDiff((d) => w(d, "b.bin", Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 31 + (i >> 3)) % 256))), (d) => w(d, "b.bin", Buffer.from(Array.from({ length: 4000 }, (_, i) => (i === 2000 ? 1 : (i * 31 + (i >> 3)) % 256)))))],
    ["content that looks like git syntax", realDiff((d) => w(d, "a.md", "x\n"), (d) => w(d, "a.md", "x\ndiff --git a/x b/x\n@@ -1 +1 @@\ncommit abcdef\nAuthor: me\n"))],
    ["a hunk header with a function context", realDiff((d) => w(d, "a.ts", "function f() {\n" + lines(30) + "}\n"), (d) => w(d, "a.ts", "function f() {\n" + lines(30).replace("line 25", "z") + "}\n"))],
  ];
  assert.ok(cases[11]![1].includes("GIT binary patch") && cases[11]![1].includes("literal "));
  assert.ok(cases[12]![1].includes("delta "), "the delta case produced a delta");
  assert.ok(cases[6]![1].includes("similarity index") && cases[6]![1].includes("rename from"));
  assert.ok(cases[7]![1].includes("copy from"));
  assert.ok(cases[8]![1].includes("old mode") && cases[8]![1].includes("new mode"));
  assert.ok(cases[3]![1].includes("deleted file mode") && cases[2]![1].includes("new file mode"));
  assert.ok(cases[10]![1].includes("Binary files "));
  assert.ok(cases[5]![1].includes("\\ No newline at end of file"));
  for (const [name, d] of cases) assert.equal(diffProblem(d), undefined, name);
  assert.equal(diffProblem(""), undefined);
});

const GOOD = "diff --git a/a.txt b/a.txt\nindex 1111111..2222222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n";
const SECOND = "diff --git a/b.txt b/b.txt\nnew file mode 100644\nindex 0000000..3333333\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+b\n";

test("the sample diffs are valid", () => {
  ok(GOOD);
  ok(GOOD + SECOND);
});

test("free text before, between and after the sections is refused", () => {
  const free = [
    "SECRET summary: I did it", "    SECRET indented", "Fixes: #3 SECRET", "Reviewed-by: x", "commit " + "c".repeat(40), "Author: Mallory <m@example.com>",
    "Date:   Mon Dec 1 00:00:00 2026", "Subject: [PATCH] SECRET", "From " + "d".repeat(40) + " Mon Sep 17 00:00:00 2001", "Signed-off-by: x", "Co-authored-by: x",
    "SECRETonewordwithnospaces", "", " ", "+SECRET", "-SECRET", "@SECRET", "\\ SECRET", "index SECRET", "--- SECRET", "new file mode SECRET",
  ];
  for (const t of free) {
    for (const [where, d] of [["before", `${t}\n${GOOD}`], ["between", GOOD + `${t}\n` + SECOND], ["after", GOOD + SECOND + `${t}\n`], ["after the last section", `${GOOD}${t}\n`]] as const) {
      assert.notEqual(diffProblem(d), undefined, `${where}: ${JSON.stringify(t)}`);
    }
  }
});

test("git log -p --format=%B style output is refused", () => {
  assert.notEqual(diffProblem(`SECRET summary: I did it\n\n${GOOD}`), undefined);
  assert.notEqual(diffProblem(`${GOOD}\nSECRET summary: I did it\n`), undefined);
  assert.notEqual(diffProblem(`${GOOD}\n\n${SECOND}`), undefined);
});

test("text that continues a finished hunk is refused, even when it starts with a space, + or -", () => {
  for (const t of [" SECRET context after the hunk", "+SECRET added after the hunk", "-SECRET removed after the hunk"]) {
    assert.match(diffProblem(GOOD + `${t}\n`) ?? "", /longer than its header|not a git diff line/);
  }
});

test("a hunk shorter than its header says is refused", () => {
  assert.match(diffProblem(GOOD.replace("@@ -1,2 +1,2 @@", "@@ -1,5 +1,5 @@") + SECOND) ?? "", /shorter/);
  assert.match(diffProblem(GOOD.replace("@@ -1,2 +1,2 @@", "@@ -1,5 +1,5 @@")) ?? "", /ends inside a hunk/);
});

test("the no-newline marker is valid only straight after a hunk line", () => {
  assert.equal(diffProblem(GOOD + "\\ No newline at end of file\n"), undefined);
  assert.equal(diffProblem(GOOD + SECOND + "\\ No newline at end of file\n"), undefined);
  assert.notEqual(diffProblem(GOOD + "diff --git a/c b/c\n\\ No newline at end of file\n"), undefined);
  assert.notEqual(diffProblem(GOOD + "\\ No newline at end of file\n\\ No newline at end of file\n"), undefined);
  assert.notEqual(diffProblem(GOOD.replace("+new\n", "+new\n\\ SECRET text\n")), undefined);
});

test("a missing final newline, a leading non-diff line and a lone --- are refused", () => {
  assert.match(diffProblem(GOOD.trimEnd()) ?? "", /newline/);
  assert.match(diffProblem("hello\n") ?? "", /must start with/);
  assert.match(diffProblem("diff --git a/x b/x\n--- a/x\nSECRET\n") ?? "", /followed by/);
  assert.notEqual(diffProblem("diff --git a/x b/x\n--- a/x\n"), undefined);
});

const PATCH = realDiff((d) => w(d, "k", "k"), (d) => w(d, "b.bin", Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) % 256))));

test("binary patch data lines are checked: free text or a wrong length is refused", () => {
  ok(PATCH);
  const rows = PATCH.split("\n");
  const first = rows.findIndex((l) => /^literal \d+$/.test(l)) + 1;
  const inject = (text: string, at = first): string => [...rows.slice(0, at), text, ...rows.slice(at)].join("\n");
  assert.notEqual(diffProblem(inject("SECRET summary: I did it")), undefined);
  assert.notEqual(diffProblem(inject("SECRETsummary")), undefined);
  assert.match(diffProblem(inject("A")) ?? "", /wrong length/);
  assert.match(diffProblem(inject("AAAAA")) ?? "", /wrong length/);
  assert.notEqual(diffProblem(PATCH + "SECRET after the patch\n"), undefined);
  assert.notEqual(diffProblem(PATCH.replace("GIT binary patch\n", "GIT binary patch\nSECRET\n")), undefined);
  assert.notEqual(diffProblem(PATCH.slice(0, PATCH.lastIndexOf("\n\n"))+"\n"), undefined);
});

test("combined-diff and other unknown headers are refused", () => {
  assert.notEqual(diffProblem("diff --cc a\nindex 1111111,2222222..3333333\n"), undefined);
  assert.notEqual(diffProblem(GOOD.replace("@@ -1,2 +1,2 @@", "@@@ -1,2 -1,2 +1,2 @@@")), undefined);
  assert.notEqual(diffProblem("diff --git \n"), undefined);
});

test("a hunk that runs past its header is refused, whichever side overflows", () => {
  const head = "diff --git a/x b/x\n--- a/x\n+++ b/x\n";
  assert.match(diffProblem(`${head}@@ -0,0 +2 @@\n-a\n+b\n+c\n`) ?? "", /longer than its header/);
  assert.match(diffProblem(`${head}@@ -2 +0,0 @@\n-a\n-b\n+c\n`) ?? "", /longer than its header|not a git diff line/);
  assert.match(diffProblem(`${head}@@ -1 +1 @@\n a\n b\n`) ?? "", /longer than its header|not a git diff line/);
});

test("a binary block must end with a blank line before anything else", () => {
  const rows = PATCH.split("\n");
  const blank = rows.indexOf("", rows.findIndex((l) => /^literal \d+$/.test(l)));
  assert.ok(blank > 0);
  const cut = rows.slice(0, blank).join("\n") + "\n"; // the first block's data, no blank line, then a new section
  assert.notEqual(diffProblem(cut + SECOND), undefined);
  assert.equal(diffProblem(rows.slice(0, blank + 1).join("\n") + "\n" + SECOND), undefined, "with the blank line it is fine");
  assert.notEqual(diffProblem(PATCH.replace(/\n\n(?=diff|$)/, "\nSECRET text\n\n")), undefined);
});
