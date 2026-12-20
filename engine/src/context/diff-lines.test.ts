import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { diffProblem, parseDiff } from "./diff-lines.ts";

const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];

/** A throwaway repo in a temp directory (never the global git config). Returns the diff of the second commit. */
function realDiff(setup: (dir: string) => void, change: (dir: string) => void, flags: string[] = ["--full-index"], cfg: string[] = []): string {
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
    return git(...cfg, "diff", ...flags, "HEAD~1", "HEAD");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const w = (dir: string, f: string, c: string | Buffer): void => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), c); };
const lines = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");
const ok = (d: string): void => assert.equal(diffProblem(d), undefined, d.slice(0, 300));


const mv = (d: string, a: string, b: string): void => { mkdirSync(dirname(join(d, b)), { recursive: true }); renameSync(join(d, a), join(d, b)); };

test("every kind of real git diff is accepted", () => {
  const cases: [string, string][] = [
    ["modify with context", realDiff((d) => w(d, "a.txt", lines(30)), (d) => w(d, "a.txt", lines(30).replace("line 15\n", "changed\nextra\n")))],
    ["two hunks", realDiff((d) => w(d, "a.txt", lines(60)), (d) => w(d, "a.txt", lines(60).replace("line 2\n", "x\n").replace("line 55\n", "y\n")))],
    ["new file", realDiff((d) => w(d, "k", "k"), (d) => w(d, "new.txt", "hello\n"))],
    ["deleted file", realDiff((d) => w(d, "gone.txt", "bye\n"), (d) => unlinkSync(join(d, "gone.txt")))],
    ["empty new file", realDiff((d) => w(d, "k", "k"), (d) => w(d, "empty.txt", ""))],
    ["no newline at end of file", realDiff((d) => w(d, "a.txt", "a\nb"), (d) => w(d, "a.txt", "a\nc"))],
    ["rename", realDiff((d) => w(d, "old.txt", lines(20)), (d) => mv(d, "old.txt", "new.txt"), ["-M", "--full-index"])],
    ["rename with an edit", realDiff((d) => w(d, "old.txt", lines(20)), (d) => { mv(d, "old.txt", "new.txt"); w(d, "new.txt", lines(20).replace("line 3", "edit")); }, ["-M", "--full-index"])],
    ["copy", realDiff((d) => w(d, "src.txt", lines(20)), (d) => { copyFileSync(join(d, "src.txt"), join(d, "dup.txt")); w(d, "src.txt", lines(20) + "more\n"); }, ["-C", "--find-copies-harder", "--full-index"])],
    ["mode change", realDiff((d) => w(d, "run.sh", "echo\n"), (d) => chmodSync(join(d, "run.sh"), 0o755))],
    ["short index", realDiff((d) => w(d, "x", "x\n"), (d) => w(d, "y", "y\n"), [])],
    ["Binary files differ", realDiff((d) => w(d, "b.bin", Buffer.from([0, 1, 2, 3])), (d) => w(d, "b.bin", Buffer.from([0, 9, 2, 3])), [])],
    ["new binary file", realDiff((d) => w(d, "k", "k"), (d) => w(d, "b.bin", Buffer.from([0, 1, 2, 3])), [])],
    ["content that looks like git syntax", realDiff((d) => w(d, "a.md", "x\n"), (d) => w(d, "a.md", "x\ndiff --git a/x b/x\n@@ -1 +1 @@\ncommit abcdef\nAuthor: me\n"))],
    ["a hunk header with a function context", realDiff((d) => w(d, "a.ts", "function f() {\n" + lines(30) + "}\n"), (d) => w(d, "a.ts", "function f() {\n" + lines(30).replace("line 25", "z") + "}\n"))],
  ];
  const text = cases.map(([, d]) => d).join("\n");
  for (const f of ["similarity index", "rename from", "rename to", "copy from", "copy to", "old mode", "new mode", "deleted file mode", "new file mode", "Binary files ", "\\ No newline at end of file", "index "]) assert.ok(text.includes(f), `fixtures cover ${f}`);
  for (const [name, d] of cases) assert.equal(diffProblem(d), undefined, name);
  assert.equal(diffProblem(""), undefined);
});

test("git's own --binary output is refused with a clear reason", () => {
  const d = realDiff((d) => w(d, "k", "k"), (d) => w(d, "b.bin", Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) % 256))), ["--binary", "--full-index"]);
  assert.ok(d.includes("GIT binary patch"));
  assert.match(diffProblem(d) ?? "", /binary patch .* not supported/);
});

// Names that git prints C-quoted (the default core.quotePath) or with a trailing tab.
const NAMES = ["é.txt", "q\"uote.txt", "back\\slash.txt", "tab\there.txt", "new\nline.txt", "my file.txt", "日本語.md", "emoji-😀.txt", "mix é \"q\" \\ x.txt"];

// What the brief shows for a name: the name, or git's quoted spelling when it would break a line.
const shown = (name: string): string => {
  if (/^[ -~]*$/.test(name) && !/["\\]/.test(name) && name === name.trim()) return name;
  const body = Array.from(Buffer.from(name)).map((b) => (b >= 0x80 ? `\\${b.toString(8)}` : String.fromCharCode(b))).join("");
  return JSON.stringify(body).replace(/\\\\(\d{3})/g, "\\$1");
};

test("quoted and spaced paths from real git are accepted and decoded: add, modify, delete, rename, binary", () => {
  for (const name of NAMES) {
    const add = realDiff((d) => w(d, "k", "k"), (d) => w(d, name, "one\n"));
    const mod = realDiff((d) => w(d, name, "one\n"), (d) => w(d, name, "two\n"));
    const del = realDiff((d) => w(d, name, "one\n"), (d) => unlinkSync(join(d, name)));
    const ren = realDiff((d) => w(d, "plain.txt", lines(20)), (d) => mv(d, "plain.txt", name), ["-M", "--full-index"]);
    const renFrom = realDiff((d) => w(d, name, lines(20)), (d) => mv(d, name, "plain.txt"), ["-M", "--full-index"]);
    const bin = realDiff((d) => w(d, name, Buffer.from([0, 1, 2])), (d) => w(d, name, Buffer.from([0, 9, 2])), []);
    for (const [kind, d, expect] of [["add", add, name], ["modify", mod, name], ["delete", del, name], ["rename to", ren, name], ["rename from", renFrom, "plain.txt"], ["binary", bin, name]] as const) {
      const r = parseDiff(d);
      assert.equal(r.problem, undefined, `${kind} ${JSON.stringify(name)}: ${d.slice(0, 200)}`);
      assert.equal(r.sections?.[0]?.file, shown(expect), `${kind} ${JSON.stringify(name)}`);
    }
  }
});

test("quoting follows git: names print quoted by default, plain with core.quotePath=false", () => {
  const quoted = realDiff((d) => w(d, "k", "k"), (d) => w(d, "é.txt", "x\n"));
  assert.ok(quoted.includes('"b/\\303\\251.txt"'), quoted);
  const raw = realDiff((d) => w(d, "k", "k"), (d) => w(d, "é.txt", "x\n"), ["--full-index"], ["-c", "core.quotePath=false"]);
  assert.ok(raw.includes("b/é.txt") && !raw.includes('"'));
  assert.equal(parseDiff(raw).sections?.[0]?.file, shown("é.txt"), "plain non-ASCII from git is shown quoted");
  assert.equal(parseDiff(raw).sections?.[0]?.file, parseDiff(quoted).sections?.[0]?.file, "the same name has the same label either way git printed it");
  const spaced = realDiff((d) => w(d, "k", "k"), (d) => w(d, "my file.txt", "x\n"));
  assert.match(spaced, /^\+\+\+ b\/my file\.txt\t$/m, "git adds a trailing tab after a name with a space");
  assert.equal(parseDiff(spaced).problem, undefined);
});

test("a diff of many files returns each decoded name in order", () => {
  const d = realDiff((d) => w(d, "k", "k"), (d) => { w(d, "é.txt", "1\n"); w(d, "plain.txt", "2\n"); w(d, "sp ace.txt", "3\n"); });
  assert.deepEqual(parseDiff(d).sections?.map((x) => x.file), ["plain.txt", "sp ace.txt", "\"\\303\\251.txt\""]);
  assert.equal(parseDiff(d).sections?.map((x) => x.text).join(""), d, "the sections cover the diff exactly");
  assert.equal(parseDiff("").sections?.length, 0);
});

const TRICKY = ["x b/y.txt", "a b/c b/d.txt", "b/b b/b"];

test("F3: names that hold ' b/' resolve to the right file for every kind of change, on real git output", () => {
  for (const name of TRICKY) {
    const other = "p b/q.txt";
    const cases: [string, string, string][] = [
      ["chmod only", realDiff((d) => w(d, name, "x\n"), (d) => chmodSync(join(d, name), 0o755)), name],
      ["add", realDiff((d) => w(d, "k", "k"), (d) => w(d, name, "x\n")), name],
      ["delete", realDiff((d) => w(d, name, "x\n"), (d) => unlinkSync(join(d, name))), name],
      ["empty file added", realDiff((d) => w(d, "k", "k"), (d) => w(d, name, "")), name],
      ["modify", realDiff((d) => w(d, name, "x\n"), (d) => w(d, name, "y\n")), name],
      ["binary", realDiff((d) => w(d, name, Buffer.from([0, 1, 2])), (d) => w(d, name, Buffer.from([0, 9, 2])), []), name],
      ["rename to", realDiff((d) => w(d, other, lines(20)), (d) => mv(d, other, name), ["-M", "--full-index"]), name],
      ["rename from", realDiff((d) => w(d, name, lines(20)), (d) => mv(d, name, other), ["-M", "--full-index"]), other],
      ["rename, both names tricky", realDiff((d) => w(d, name, lines(20)), (d) => mv(d, name, "z b/z b/w.txt"), ["-M", "--full-index"]), "z b/z b/w.txt"],
      ["copy", realDiff((d) => w(d, name, lines(20)), (d) => { mkdirSync(dirname(join(d, other)), { recursive: true }); copyFileSync(join(d, name), join(d, other)); w(d, name, lines(20) + "more\n"); }, ["-C", "--find-copies-harder", "--full-index"]), other],
    ];
    for (const [kind, d, expect] of cases) {
      const r = parseDiff(d);
      assert.equal(r.problem, undefined, `${kind} ${name}: ${d.slice(0, 160)}`);
      assert.ok(r.sections?.some((x) => x.file === expect), `${kind} ${name}: got ${JSON.stringify(r.sections?.map((x) => x.file))}`);
    }
    assert.ok(cases[0]![1].includes("old mode") && cases[6]![1].includes("rename to") && cases[9]![1].includes("copy to"));
  }
});

test("F1: a CRLF file: git strips the carriage return from the hunk header, so real output is accepted", () => {
  const crlf = (n: number): string => `function f() {\r\n${Array.from({ length: n }, (_, i) => `  line ${i}\r\n`).join("")}}\r\n`;
  const d = realDiff((dir) => w(dir, "a.js", crlf(30)), (dir) => w(dir, "a.js", crlf(30).replace("line 25", "changed")));
  assert.match(d, /^@@ .* @@ function f\(\) \{$/m, "the hunk header has the function line without its carriage return");
  assert.match(d, /line 24\r$/m, "the body lines keep theirs");
  assert.equal(diffProblem(d), undefined);
});

const SEPARATORS = ["a\u2028b.bin", "a\u2029b.bin", "a\u0085b.bin", "\u2028", "x\u2029"];

test("B2: a real binary diff with core.quotePath=false and names with U+2028, U+2029 or U+0085 is read, and shown on one line", () => {
  for (const name of SEPARATORS) {
    const d = realDiff((dir) => w(dir, name, Buffer.from([0, 1, 2])), (dir) => w(dir, name, Buffer.from([0, 9, 2])), [], ["-c", "core.quotePath=false"]);
    assert.ok(d.includes("Binary files "), `real git printed a binary diff for ${JSON.stringify(name)}: ${JSON.stringify(d)}`);
    const r = parseDiff(d);
    assert.equal(r.problem, undefined, JSON.stringify(name));
    const file = r.sections?.[0]?.file ?? "";
    assert.ok(!/[\n\r\u2028\u2029\u0085]/.test(file), `${JSON.stringify(name)} shown as ${JSON.stringify(file)}`);
    assert.equal(r.sections?.length, 1);
  }
});

test("B2: the same names as add, delete and rename with core.quotePath=false", () => {
  const cfg = ["-c", "core.quotePath=false"];
  for (const name of SEPARATORS) {
    const diffs = [
      realDiff((d) => w(d, "k", "k"), (d) => w(d, name, Buffer.from([0, 1])), [], cfg),
      realDiff((d) => w(d, name, Buffer.from([0, 1])), (d) => unlinkSync(join(d, name)), [], cfg),
      realDiff((d) => w(d, name, lines(20)), (d) => mv(d, name, "plain.txt"), ["-M", "--full-index"], cfg),
      realDiff((d) => w(d, "plain.txt", lines(20)), (d) => mv(d, "plain.txt", name), ["-M", "--full-index"], cfg),
    ];
    for (const d of diffs) assert.equal(diffProblem(d), undefined, `${JSON.stringify(name)} ${JSON.stringify(d.slice(0, 200))}`);
  }
});
