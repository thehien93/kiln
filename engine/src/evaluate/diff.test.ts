import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { cleanup, commitFiles, entry, initBare, plainGit, tmp } from "../git/test-helpers.ts";
import { keyOf } from "../context/diff-paths.ts";
import { EvaluateFailure } from "./errors.ts";
import { assertWholeDiff, makeEvalDiff } from "./diff.ts";

let dir: string;
let project: ProjectGit;
let base: string;
let head: string;
const BIG = "line one\nline two\nline three\nline four\nline five\nline six\n";

before(async () => {
  dir = await tmp();
  const engineGit = await initBare(join(dir, "engine.git"));
  project = { dir, engineGit, mirrorGit: join(dir, "mirror.git"), lockPath: join(dir, "lock") };
  base = await commitFiles(engineGit, {
    "keep.txt": "same\n", "edit.txt": BIG, "gone.txt": "bye\n", "old name.txt": BIG, "sub dir": { "é.txt": "x\n" }, "run.sh": "echo\n",
    "img.bin": Buffer.from([0, 1, 2, 3, 0, 255]),
  });
  head = await commitFiles(engineGit, {
    "keep.txt": "same\n", "edit.txt": BIG.replace("three", "THREE"), "new name.txt": BIG, "sub dir": { "é.txt": "y\n", "ü new.txt": "n\n" }, "run.sh": entry("100755", "echo\n"),
    "img.bin": Buffer.from([0, 1, 2, 3, 0, 254]), "empty.txt": "",
  }, { parent: base });
});
after(async () => { await cleanup(dir); });

const fail = async (p: Promise<unknown>): Promise<EvaluateFailure> => {
  try { await p; } catch (e) { assert.ok(e instanceof EvaluateFailure, String(e)); return e; }
  throw new Error("expected a failure");
};

test("an honest diff (edit, add, delete, 100% rename, mode change, binary, spaces, non-ASCII, empty file) is whole text", async () => {
  const d = await makeEvalDiff(project, base, head);
  for (const want of ["a/edit.txt", "a/gone.txt", "rename from old name.txt", "rename to new name.txt", "old mode 100644", "new mode 100755", "Binary files", "empty.txt", "\\303\\251.txt"]) assert.ok(d.includes(want), want);
  assert.ok(!d.includes("GIT binary patch"));
});

test("hostile config in the repo and in the environment cannot change the format", async () => {
  await appendFile(join(project.engineGit, "config"), "[diff]\n\tnoprefix = true\n\tsubmodule = log\n\trenames = copies\n\texternal = echo\n\talgorithm = patience\n\tmnemonicPrefix = true\n\tcolorMoved = zebra\n[color]\n\tdiff = always\n\tui = always\n[core]\n\tquotePath = false\n");
  const d = await makeEvalDiff(project, base, head);
  assert.match(d, /^diff --git a\/edit\.txt b\/edit\.txt$/m);
  assert.ok(!d.includes("\u001b["), "no colour");
  // Positive control (L83): the same config does change what plain git prints, so the test above can fail.
  const plain = await plainGit(["--git-dir", project.engineGit, "diff", base, head], {});
  assert.ok(!plain.includes("diff --git a/edit.txt b/edit.txt"), "the hostile config is in effect for plain git");
});

test("a diff over the limit is refused, never shortened", async () => {
  const e = await fail(makeEvalDiff(project, base, head, 200));
  assert.equal(e.code, "diff_refused");
  assert.equal((await fail(makeEvalDiff(project, base, head, 1))).code, "diff_refused");
});

test("git failing (unknown commit) is infra, not a verdict", async () => {
  const e = await fail(makeEvalDiff(project, base, "1".repeat(40)));
  assert.equal(e.code, "diff_failed");
});

test("equal trees give an empty diff, and that is fine", async () => {
  const same = await commitFiles(project.engineGit, { "keep.txt": "same\n" }, { date: "2026-02-01T00:00:00Z" });
  const same2 = await commitFiles(project.engineGit, { "keep.txt": "same\n" }, { parent: same, date: "2026-02-02T00:00:00Z" });
  assert.equal(await makeEvalDiff(project, same, same2), "");
});

const gitOut = async (...args: string[]): Promise<Buffer> => (await runGit(args, { gitDir: project.engineGit })).stdout;
const OPTS = ["--no-ext-diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--find-renames=50%", "--ignore-submodules=none"];
const files = async (): Promise<string> => (await gitOut("diff", ...OPTS, base, head)).toString();
const summaries = async (): Promise<{ numstat: Buffer; raw: Buffer }> => ({ numstat: await gitOut("diff", "--numstat", "-z", ...OPTS, base, head), raw: await gitOut("diff", "--raw", "-z", "--no-abbrev", ...OPTS, base, head) });

test("a cut that the text alone cannot show is found by numstat and raw: whole sections dropped, the tail after `rename to`, an empty diff", async () => {
  const full = await files();
  const sum = await summaries();
  const sections = full.split(/^(?=diff --git )/m);
  assert.ok(sections.length >= 8);
  const bad = (diff: string, s = sum, trees = ["a", "b"]): void => assert.throws(() => assertWholeDiff(diff, s, trees), (e: unknown) => e instanceof EvaluateFailure && e.code === "diff_refused");
  assertWholeDiff(full, sum, ["a", "b"]);
  bad(sections.slice(0, -1).join(""));
  bad(sections.slice(1).join(""));
  bad(sections.filter((s, i) => i !== 3).join(""));
  bad("");
  bad(full.slice(0, full.indexOf("rename to") + "rename to new name.txt\n".length));
  assertWholeDiff("", { numstat: Buffer.alloc(0), raw: Buffer.alloc(0) }, ["same", "same"]);
  bad("", { numstat: Buffer.alloc(0), raw: Buffer.alloc(0) }, ["a", "b"]);
  bad(full, { numstat: Buffer.alloc(0), raw: Buffer.alloc(0) });
});

test("M2: makeEvalDiff calls the whole-diff check: a runner that hands back a cut diff is refused", async () => {
  const honest = await makeEvalDiff(project, base, head);
  const cut = honest.slice(0, honest.indexOf("diff --git a/gone.txt")); // whole sections dropped from the end of the list
  assert.ok(cut.length > 0 && cut.length < honest.length);
  const cutRun: typeof runGit = (args, o) => (args.includes("--src-prefix=a/") && !args.includes("--numstat") && !args.includes("--raw") ? Promise.resolve({ stdout: Buffer.from(cut), stderr: "", exitCode: 0 }) : runGit(args, o));
  const e = await fail(makeEvalDiff(project, base, head, undefined, cutRun));
  assert.equal(e.code, "diff_refused");
  assert.match(e.message, /not whole/);
  const emptyRun: typeof runGit = (args, o) => (args.includes("--src-prefix=a/") && !args.includes("--numstat") && !args.includes("--raw") ? Promise.resolve({ stdout: Buffer.alloc(0), stderr: "", exitCode: 0 }) : runGit(args, o));
  assert.equal((await fail(makeEvalDiff(project, base, head, undefined, emptyRun))).code, "diff_refused");
  assert.equal(await makeEvalDiff(project, base, head, undefined, runGit), honest, "control: the real runner is accepted");
});

test("M3: the byte limit is exact: a diff of exactly maxBytes passes, one byte less is refused", async () => {
  const honest = await makeEvalDiff(project, base, head);
  const n = Buffer.byteLength(honest);
  assert.equal(await makeEvalDiff(project, base, head, n), honest);
  assert.equal((await fail(makeEvalDiff(project, base, head, n - 1))).code, "diff_refused");
});

test("M1: a file turned into a symlink (two sections, one name) is an honest diff, not a refusal", async () => {
  const b = await commitFiles(project.engineGit, { "f.txt": "target\n", "other.txt": "o\n" });
  const h = await commitFiles(project.engineGit, { "f.txt": entry("120000", "other.txt"), "other.txt": "o\n" }, { parent: b });
  const d = await makeEvalDiff(project, b, h);
  assert.equal((d.match(/^diff --git /gm) ?? []).length, 2, "git prints a delete and a new symlink");
  const g = await commitFiles(project.engineGit, { "f.txt": entry("160000", "3".repeat(40)), "other.txt": "o\n" }, { parent: b });
  assert.ok((await makeEvalDiff(project, b, g)).includes("Subproject commit"));
});

test("m3: the two summaries differ from the diff only by --unified, and they are numstat and raw, not patches", async () => {
  const calls: Array<{ args: readonly string[]; out: Buffer }> = [];
  const spy: typeof runGit = async (args, o) => {
    const r = await runGit(args, o);
    calls.push({ args, out: r.stdout });
    return r;
  };
  await makeEvalDiff(project, base, head, undefined, spy);
  const diffCall = calls.find((c) => c.args.includes("--unified=3") && !c.args.includes("--numstat") && !c.args.includes("--raw"));
  const numstat = calls.find((c) => c.args.includes("--numstat"));
  const raw = calls.find((c) => c.args.includes("--raw"));
  assert.ok(diffCall && numstat && raw, "three commands");
  const drop = (a: readonly string[], ...x: string[]): string[] => a.filter((o) => !x.includes(o) && !o.startsWith("--unified"));
  assert.deepEqual(drop(numstat.args, "--numstat", "-z"), drop(diffCall.args));
  assert.deepEqual(drop(raw.args, "--raw", "-z", "--no-abbrev"), drop(diffCall.args));
  assert.ok(!numstat.args.some((a) => a.startsWith("--unified")) && !raw.args.some((a) => a.startsWith("--unified")));
  for (const c of [numstat, raw]) assert.ok(!c.out.toString("latin1").includes("diff --git") && !c.out.toString("latin1").includes("\n@@ "), "not a patch");
  assert.ok(numstat.out.length > 0 && numstat.out.at(-1) === 0 && raw.out.at(-1) === 0, "NUL terminated records");
  assert.ok(diffCall.out.toString().startsWith("diff --git"));
});
