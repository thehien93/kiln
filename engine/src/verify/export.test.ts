import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { GitError, openProjectRepos, runGit } from "../git/index.ts";
import { commitFiles, entry } from "../git/test-helpers.ts";
import { ATTRIBUTES, exportTree } from "./export.ts";
import { ExportRejectedError, VerifyInputError } from "./errors.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

let fx: Fixture;
before(async () => { fx = await buildFixture(); });
after(async () => { await fx.cleanup(); });

function listTar(tar: Buffer): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const p = execFile("tar", ["-tf", "-"], { maxBuffer: 64 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out.split("\n").filter(Boolean).sort())));
    p.stdin!.end(tar);
  });
}

async function tarText(tar: Buffer, member: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const p = execFile("tar", ["-xOf", "-", member], { maxBuffer: 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out)));
    p.stdin!.end(tar);
  });
}

const tree = {
  ".gitattributes": "/tests export-ignore\nstamp.txt export-subst\n",
  "stamp.txt": "version=$Format:%H$\n",
  tests: { "fail.sh": "exit 1\n" },
  sub: { ".gitattributes": "*.fail export-ignore\n", "x.fail": "y\n", "ok.txt": "ok\n" },
  link: entry("120000", "/etc/passwd"),
};

test("export-ignore and export-subst in any .gitattributes of the tree do not drop or change a file (spec 7.4, I11)", async () => {
  const sha = await commitFiles(fx.project.engineGit, tree, { branch: "attr", date: "2026-02-01T00:00:00Z" });
  const control = await runGit(["-c", "core.attributesFile=/dev/null", "archive", "--format=tar", sha], { gitDir: fx.project.engineGit });
  assert.ok(!(await listTar(control.stdout)).includes("tests/fail.sh"), "control: plain git archive drops the file, so this test can fail");
  assert.notEqual((await tarText(control.stdout, "stamp.txt")).trim(), "version=$Format:%H$", "control: plain git archive rewrites export-subst");
  const e = await exportTree(fx.project, sha);
  const names = await listTar(e.tar);
  for (const want of ["tests/fail.sh", "sub/x.fail", "sub/ok.txt", ".gitattributes", "sub/.gitattributes", "link", "stamp.txt"]) assert.ok(names.includes(want), `missing ${want}: ${names.join(" ")}`);
  assert.equal((await tarText(e.tar, "stamp.txt")).trim(), "version=$Format:%H$");
  assert.equal(e.sha, sha);
});

test("the export has no .git, and info/attributes is the neutralizing line; openProjectRepos still accepts the repo", async () => {
  const e = await exportTree(fx.project, fx.sha);
  assert.ok(!(await listTar(e.tar)).some((n) => n.split("/").includes(".git")));
  assert.equal(await readFile(join(fx.project.engineGit, "info", "attributes"), "utf8"), ATTRIBUTES);
  assert.match(ATTRIBUTES, /^\* -export-ignore -export-subst /);
  await openProjectRepos(fx.dir);
});

test("a tampered info/attributes is rewritten before the export", async () => {
  await rm(join(fx.project.engineGit, "info", "attributes"));
  await exportTree(fx.project, fx.sha);
  assert.equal(await readFile(join(fx.project.engineGit, "info", "attributes"), "utf8"), ATTRIBUTES);
});

// A failure of this test was seen once in a loaded full run and its message was not kept (issue #98), so the cause is
// not known. Each step is named and timed, and a failure shows the git error code, exit code and stderr (not only
// "could not start git"), so the next failure carries its cause.
async function step<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await fn();
  } catch (e) {
    const g = e instanceof GitError ? ` [git code ${e.code}, exit ${String(e.exitCode)}, stderr ${JSON.stringify(e.stderr)}]` : "";
    throw new Error(`step "${label}" failed after ${Date.now() - t0} ms: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}${g}`);
  }
}

test("a failing step names itself, its elapsed time, the git error code, exit code and stderr", async () => {
  await assert.rejects(
    step("commit older", async () => { throw new GitError("SPAWN_FAILED", "could not start git (EAGAIN)", { exitCode: 128, stderr: "fatal: boom" }); }),
    /step "commit older" failed after \d+ ms: GitError: could not start git \(EAGAIN\) \[git code SPAWN_FAILED, exit 128, stderr "fatal: boom"\]/,
  );
});

// Two one-file commits on one branch, so the older one is not the branch head. A full kit tree (fx.commit) would
// cost about 40 git processes per commit for nothing this test looks at; on a machine with a full process table
// every extra spawn is another chance for one to fail or stall.
test("exactly the commit asked for is exported, not the branch head", async () => {
  const gitDir = fx.project.engineGit;
  const older = await step("commit older", () => commitFiles(gitDir, { "marker.txt": "older\n" }, { branch: "pick", date: "2026-04-01T00:00:00Z" }));
  const newer = await step("commit newer", () => commitFiles(gitDir, { "marker.txt": "newer\n" }, { branch: "pick", parent: older, date: "2026-04-01T00:00:01Z" }));
  const head = (await step("rev-parse the branch", () => runGit(["rev-parse", "refs/heads/pick"], { gitDir }))).stdout.toString().trim();
  assert.equal(head, newer, "the branch head is the newer commit");
  const exportedOlder = await step("export the older commit", () => exportTree(fx.project, older));
  assert.equal(exportedOlder.sha, older, "the export reports the commit that was asked for");
  assert.equal((await step("read marker.txt of the older export", () => tarText(exportedOlder.tar, "marker.txt"))).trim(), "older");
  const exportedNewer = await step("export the newer commit", () => exportTree(fx.project, newer));
  assert.equal((await step("read marker.txt of the newer export", () => tarText(exportedNewer.tar, "marker.txt"))).trim(), "newer");
});

test("a commit that is not in engine.git is a VerifyInputError; a bad sha is refused", async () => {
  await assert.rejects(exportTree(fx.project, "a".repeat(40)), VerifyInputError);
  await assert.rejects(exportTree(fx.project, "main"));
});

test("a tree with a .git directory is rejected as hostile, as are size limits", async () => {
  const sha = await commitFiles(fx.project.engineGit, { ".git": { config: "[core]\n" }, a: "b" }, { branch: "hostile", date: "2026-03-01T00:00:00Z" });
  await assert.rejects(exportTree(fx.project, sha), (e: unknown) => e instanceof ExportRejectedError && /\.git/.test(e.message));
  await assert.rejects(exportTree(fx.project, fx.sha, { maxBytes: 1024 }), (e: unknown) => e instanceof ExportRejectedError && /bytes/.test(e.message));
});
