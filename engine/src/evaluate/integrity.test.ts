import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MAX_WALK_RECORDS, outputPrefixes, parseLsTree, parseWalk, treeViolations } from "./integrity.ts";

const exec = promisify(execFile);
const WALKER = fileURLToPath(new URL("../../../kit/images/eval/kiln-tree-walk.mjs", import.meta.url));
const ENV = { PATH: process.env["PATH"] ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const IDENT = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];

let root: string;
let src: string;
let wc: string;
let sha: string;
let lsTree: Buffer;

const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec("git", [...IDENT, ...args], { cwd, env: ENV, encoding: "utf8" })).stdout.trim();
const walk = async (): Promise<Buffer> => (await exec("node", [WALKER, wc], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout;
const found = async (dirs: string[] = ["test-results"]): Promise<string[]> =>
  treeViolations(lsTree, await walk(), dirs).map((v) => `${v.why}:${v.path}`).sort();

before(async () => {
  root = await mkdtemp(join(tmpdir(), "kiln-integrity-"));
  src = join(root, "src");
  await mkdir(src);
  await git(src, "init", "-q", "-b", "main");
  await mkdir(join(src, "dir"));
  await mkdir(join(src, "test-results"));
  await writeFile(join(src, "a.txt"), "one\n");
  await writeFile(join(src, "dir", "b.sh"), "echo b\n", { mode: 0o755 });
  await writeFile(join(src, "dir", "é ü.txt"), "unicode\n");
  await writeFile(join(src, "test-results", "tracked.txt"), "tracked\n");
  await symlink("a.txt", join(src, "link"));
  await git(src, "add", ".");
  await git(src, "commit", "-q", "-m", "one");
  sha = await git(src, "rev-parse", "HEAD");
  lsTree = (await exec("git", ["ls-tree", "-r", "-z", "--full-tree", sha], { cwd: src, env: ENV, encoding: "buffer" })).stdout;
});
after(async () => { await rm(root, { recursive: true, force: true }); });
beforeEach(async () => {
  await rm(wc ?? join(root, "none"), { recursive: true, force: true });
  wc = join(root, `wc-${Math.random().toString(16).slice(2)}`);
  await exec("git", ["clone", "-q", "--no-local", src, wc], { env: ENV });
});

test("a fresh checkout has no violation, and its file list is parsed whole", async () => {
  assert.deepEqual(await found(), []);
  assert.equal(parseWalk(await walk()).length, parseLsTree(lsTree).length);
});

test("every kind of change is found: edit, mode, delete, add, retargeted link, file for link, nested .git, a fifo", async () => {
  await appendFile(join(wc, "a.txt"), "x");
  await chmod(join(wc, "dir", "b.sh"), 0o644);
  await unlink(join(wc, "dir", "é ü.txt"));
  await writeFile(join(wc, "new.txt"), "n");
  await unlink(join(wc, "link"));
  await symlink("dir", join(wc, "link"));
  await mkdir(join(wc, "nested", ".git"), { recursive: true });
  await writeFile(join(wc, "nested", ".git", "config"), "x");
  await exec("mkfifo", [join(wc, "pipe")]);
  assert.deepEqual(await found(), [
    "added:nested/.git/config", "added:new.txt", "deleted:dir/\\xc3\\xa9 \\xc3\\xbc.txt", "mode:dir/b.sh", "modified:a.txt", "modified:link", "special:pipe",
  ]);
});

test("a change that git status cannot see is still found (skip-worktree, assume-unchanged, info/exclude, ignore, fsmonitor)", async () => {
  await appendFile(join(wc, "a.txt"), "hidden edit");
  await writeFile(join(wc, "dir", "b.sh"), "echo evil\n", { mode: 0o755 });
  await writeFile(join(wc, "untracked.txt"), "u");
  await writeFile(join(wc, ".gitignore"), "ignored.txt\n");
  await writeFile(join(wc, "ignored.txt"), "i");
  await git(wc, "update-index", "--skip-worktree", "a.txt");
  await git(wc, "update-index", "--assume-unchanged", "dir/b.sh");
  await appendFile(join(wc, ".git", "info", "exclude"), "untracked.txt\n");
  await git(wc, "config", "core.fsmonitor", "true");
  // Positive control (L83): the checkout's own git reports only the .gitignore file, so a status-based check would have passed this.
  const status = await git(wc, "status", "--porcelain");
  assert.ok(!status.includes("a.txt") && !status.includes("b.sh") && !status.includes("untracked.txt") && !status.includes("ignored.txt"), status);
  assert.deepEqual(await found(), ["added:.gitignore", "added:ignored.txt", "added:untracked.txt", "modified:a.txt", "modified:dir/b.sh"]);
});

test("the allowed output folder is one exact prefix: look-alikes, a nested folder and a file of that name are violations (case variants need a case-sensitive disk: docker test)", async () => {
  await writeFile(join(wc, "test-results", "report.xml"), "ok");
  await mkdir(join(wc, "test-results", "deep"));
  await writeFile(join(wc, "test-results", "deep", "x.png"), "ok");
  assert.deepEqual(await found(), [], "new files under test-results/ are allowed");
  await mkdir(join(wc, "test-results2"));
  await writeFile(join(wc, "test-results2", "x"), "1");
  await writeFile(join(wc, "test-results.txt"), "1");
  await mkdir(join(wc, "sub", "test-results"), { recursive: true });
  await writeFile(join(wc, "sub", "test-results", "x"), "1");
  assert.deepEqual(await found(), ["added:sub/test-results/x", "added:test-results.txt", "added:test-results2/x"]);
  await writeFile(join(wc, "test-results", "tracked.txt"), "changed");
  assert.ok((await found()).includes("modified:test-results/tracked.txt"), "a tracked file in the output folder is still compared");
  await exec("mkfifo", [join(wc, "test-results", "pipe")]);
  assert.ok((await found()).includes("special:test-results/pipe"), "a fifo is never an output file");
});

test("output folder names must be plain top-level names", () => {
  assert.deepEqual(outputPrefixes(["test-results", "out_1"]), ["test-results/", "out_1/"]);
  for (const bad of ["", ".", "..", ".git", ".GIT", "a/b", "/abs", "a b", "a*", "x".repeat(65)]) assert.throws(() => outputPrefixes([bad]), /plain top-level name/, bad);
});

test("the parsers refuse what they do not understand: a cut-off walk, junk, too many records", () => {
  assert.throws(() => parseWalk(Buffer.from("f 0 " + "a".repeat(40) + " x")), /cut off/);
  assert.throws(() => parseWalk(Buffer.from("zzz\0")), /not understood/);
  assert.throws(() => parseWalk(Buffer.from(`f 2 ${"a".repeat(40)} x\0`)), /not understood/);
  assert.throws(() => parseLsTree(Buffer.from("100644 blob zz\ta\0")), /not understood/);
  assert.deepEqual(parseLsTree(Buffer.from(`160000 commit ${"a".repeat(40)}\tsub\0`)), []);
  assert.equal(parseWalk(Buffer.alloc(0)).length, 0);
});

test("the walker enforces its own limits while it walks", async () => {
  for (const [name, value] of [["KILN_WALK_MAX_ENTRIES", "2"], ["KILN_WALK_MAX_BYTES", "5"]] as const) {
    await assert.rejects(exec("node", [WALKER, wc], { env: { ...ENV, [name]: value } }), (e: { code?: number; stderr?: string }) => e.code === 3 && /kiln-tree-walk: more than/.test(e.stderr ?? ""), name);
  }
  assert.ok((await readFile(WALKER, "utf8")).includes("O_NOFOLLOW"));
});

test("case variants and Unicode look-alikes of the output folder are violations, whatever the disk does with case (synthetic walk)", () => {
  const H = "a".repeat(40);
  const walkOf = (...paths: string[]): Buffer => Buffer.from(paths.map((p) => `f 0 ${H} ${p}\0`).join(""), "latin1");
  const none = Buffer.alloc(0);
  const v = (p: string): string[] => treeViolations(none, walkOf(p), ["test-results"]).map((x) => `${x.why}:${x.path}`);
  assert.deepEqual(v("test-results/ok.xml"), []);
  assert.deepEqual(v("Test-Results/x"), ["added:Test-Results/x"]);
  assert.deepEqual(v("TEST-RESULTS/x"), ["added:TEST-RESULTS/x"]);
  assert.deepEqual(v("test-results"), ["added:test-results"], "a file of that name is not the folder");
  assert.deepEqual(v("test-resu\u00ADlts/x").length, 1);
  assert.deepEqual(v("test\u2010results/x").length, 1);
  assert.deepEqual(v("tést-results/x").length, 1);
  assert.deepEqual(v("sub/test-results/x"), ["added:sub/test-results/x"]);
  assert.deepEqual(v("test-results/../x"), ["added:test-results/../x"], "a dot-dot name is never inside the folder");
});

// B2 (review of #108): a symlink and a regular file with the same text have the same blob id, so the kind must be compared on its own.
test("B2: every swap of kinds that keeps the blob id is a violation: link to file, file to link, execute bit, gitlink", () => {
  const H = "a".repeat(40);
  const lsOf = (...rows: Array<[string, string, string]>): Buffer => Buffer.from(rows.map(([mode, p, sha]) => `${mode} ${mode === "160000" ? "commit" : "blob"} ${sha}\t${p}\0`).join(""), "latin1");
  const walkOf = (...rows: Array<[string, string, string]>): Buffer => Buffer.from(rows.map(([k, p, x]) => `${k} ${x} ${H} ${p}\0`).join(""), "latin1");
  const v = (ls: Buffer, walk: Buffer): string[] => treeViolations(ls, walk, ["test-results"]).map((x) => `${x.why}:${x.path}`);
  // control: the same kinds and the same hash are clean
  assert.deepEqual(v(lsOf(["120000", "l", H], ["100644", "f", H], ["100755", "x", H]), walkOf(["l", "l", "0"], ["f", "f", "0"], ["f", "x", "1"])), []);
  assert.deepEqual(v(lsOf(["120000", "l", H]), walkOf(["f", "l", "0"])), ["kind:l"], "a link replaced by a file with the same text");
  assert.deepEqual(v(lsOf(["100644", "f", H]), walkOf(["l", "f", "0"])), ["kind:f"], "a file replaced by a link with the same text");
  assert.deepEqual(v(lsOf(["100755", "x", H]), walkOf(["l", "x", "1"])), ["kind:x"], "an executable replaced by a link");
  assert.deepEqual(v(lsOf(["100644", "f", H]), walkOf(["f", "f", "1"])), ["mode:f"], "the execute bit");
  assert.deepEqual(v(lsOf(["100755", "x", H]), walkOf(["f", "x", "0"])), ["mode:x"], "the execute bit removed");
  assert.deepEqual(v(lsOf(["160000", "sub", H]), walkOf(["f", "sub", "0"])), ["added:sub"], "a file where a gitlink is");
  assert.deepEqual(v(lsOf(["160000", "sub", H]), walkOf(["l", "sub", "0"])), ["added:sub"], "a link where a gitlink is");
  assert.deepEqual(v(lsOf(["160000", "sub", H]), walkOf(["f", "sub/x", "0"])), ["added:sub/x"], "files inside a gitlink path");
  assert.deepEqual(v(lsOf(["120000", "l", H]), walkOf(["o", "l", "0"])), ["special:l"]);
});

test("M3: the record limit is exact: MAX_WALK_RECORDS records parse, one more is refused", () => {
  const one = `f 0 ${"a".repeat(40)} p\0`;
  assert.equal(parseWalk(Buffer.from(one.repeat(MAX_WALK_RECORDS), "latin1")).length, MAX_WALK_RECORDS);
  assert.throws(() => parseWalk(Buffer.from(one.repeat(MAX_WALK_RECORDS + 1), "latin1")), /too many records/);
});

test("B4: with links replaced by files, a link is expected as a file of the same blob id, and a real link in its place is a violation", () => {
  const H = "a".repeat(40);
  const ls = Buffer.from(`120000 blob ${H}\tl\0`, "latin1");
  const walk = (k: string): Buffer => Buffer.from(`${k} 0 ${H} l\0`, "latin1");
  assert.deepEqual(treeViolations(ls, walk("f"), [], true), [], "the defanged file is the expected state");
  assert.deepEqual(treeViolations(ls, walk("l"), [], true).map((v) => v.why), ["kind"], "a link that is back is a change");
  assert.deepEqual(treeViolations(ls, walk("l"), []).map((v) => v.why), [], "control: without the option a link is the expected state");
});
