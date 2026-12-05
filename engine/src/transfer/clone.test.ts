import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, readFile, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { publish, runGit } from "../git/index.ts";
import { cleanup, commitFiles, entry } from "../git/test-helpers.ts";
import { TransferError, cloneWorkspace, verifyWorkspace } from "./index.ts";
import { commitIn, localRunner, makeFixture, wgit, workRepo } from "./test-fixtures.ts";
import type { Fixture } from "./test-fixtures.ts";

let f: Fixture;
let runner: ReturnType<typeof localRunner>;
let n = 0;
before(async () => {
  f = await makeFixture();
  runner = localRunner(join(f.dir, "home"));
  await mkdir(join(f.dir, "home"));
});
after(async () => { await cleanup(f.dir); });

async function emptyWs(): Promise<string> {
  const dir = join(f.dir, `ws${n++}`);
  await mkdir(dir);
  return dir;
}
const clone = (workDir: string, sha: string, extra: object = {}) =>
  cloneWorkspace(f.project, runner, { sha, base: "main", workDir, mirrorDir: f.project.mirrorGit, ...extra });
const headOf = async (dir: string): Promise<string> => (await runGit(["--git-dir", join(dir, ".git"), "rev-parse", "HEAD"], { cwd: dir })).stdout.toString().trim();

describe("clone", () => {
  test("checks out exactly the assigned SHA, detached, publishing the mirror first when it lacks the SHA", async () => {
    const second = await commitFiles(f.project.engineGit, { "a.txt": "two\n", "b.txt": "b\n" }, { parent: f.base, branch: "main" });
    const ws = await emptyWs();
    // The mirror has not been published yet: cloneWorkspace has to do it.
    const got = await clone(ws, f.base);
    assert.deepEqual(got, { sha: f.base, branch: null });
    assert.equal(await headOf(ws), f.base);
    assert.equal(await readFile(join(ws, "a.txt"), "utf8"), "one\n", "the older commit, not the tip of main");
    const ws2 = await emptyWs();
    await clone(ws2, second);
    assert.equal(await readFile(join(ws2, "b.txt"), "utf8"), "b\n");
  });

  test("a named checkout puts the branch on the SHA", async () => {
    const ws = await emptyWs();
    const got = await clone(ws, f.base, { branch: "kiln/t1" });
    assert.deepEqual(got, { sha: f.base, branch: "kiln/t1" });
    const sym = (await runGit(["--git-dir", join(ws, ".git"), "symbolic-ref", "HEAD"], { cwd: ws })).stdout.toString().trim();
    assert.equal(sym, "refs/heads/kiln/t1");
  });

  test("a SHA the engine does not have fails with an infrastructure error", async () => {
    const err = await clone(await emptyWs(), "1".repeat(40)).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof TransferError);
    assert.equal(err.code, "SHA_NOT_IN_MIRROR");
    assert.equal(err.kind, "infrastructure");
  });

  test("hostile content: odd names, symlinks, a filter in .gitattributes, a gitlink and .gitmodules", async () => {
    const files = {
      "a.txt": "one\n",
      ".gitattributes": "* filter=evil\n*.txt working-tree-encoding=UTF-8\n*.sh eol=crlf\n",
      ".gitmodules": '[submodule "x"]\n\tpath = sub\n\turl = file:///etc\n',
      sub: entry("160000", "2".repeat(40)),
      "sp ace.txt": "s\n",
      "-dash": "d\n",
      "new\nline": "n\n",
      "ünï.txt": "u\n",
      "abs-link": entry("120000", "/etc/passwd"),
      "up-link": entry("120000", "../../../../etc"),
      "script.sh": "echo hi\n",
      dir: { "x.txt": "x\n", "link-in-dir": entry("120000", "../a.txt") },
    };
    const sha = await commitFiles(f.project.engineGit, files, { parent: f.base, branch: "main", date: "2026-01-02T00:00:00Z" });
    const ws = await emptyWs();
    const marker = join(f.dir, "filter-ran");
    // Repo content cannot define the filter, but even a user-level config must not reach the clone.
    const trap = join(f.dir, "home", ".gitconfig");
    await writeFile(trap, `[filter "evil"]\n\tsmudge = touch ${marker}\n\trequired = true\n[core]\n\thooksPath = ${f.dir}/hooks\n`);
    await clone(ws, sha);
    assert.equal(await headOf(ws), sha);
    assert.equal(await lstat(marker).then(() => true, () => false), false, "no filter ran");
    assert.equal(await readlink(join(ws, "abs-link")), "/etc/passwd", "symlinks are links, not followed");
    assert.deepEqual((await readdir(join(ws, "sub"))), [], "the gitlink is an empty directory: no submodule fetched");
    assert.equal(await lstat(join(ws, ".git", "modules")).then(() => true, () => false), false);
    assert.equal(await readFile(join(ws, "new\nline"), "utf8"), "n\n");
  });

  test("a huge tree checks out and verifies", async () => {
    const work = await workRepo(f, "huge");
    for (let d = 0; d < 100; d++) {
      await mkdir(join(work, `d${d}`), { recursive: true });
      for (let i = 0; i < 100; i++) await writeFile(join(work, `d${d}`, `f${i}.txt`), `${d}-${i}\n`);
    }
    await wgit(work, ["add", "-A"]);
    await wgit(work, ["commit", "--quiet", "-m", "huge"]);
    const sha = await wgit(work, ["rev-parse", "HEAD"]);
    await runGit(["fetch", "--quiet", "--", work, `+refs/heads/kiln/t1:refs/heads/kiln/huge`], { gitDir: f.project.engineGit });
    await publish(f.project, { base: "main" });
    const ws = await emptyWs();
    await clone(ws, sha);
    assert.equal((await readdir(join(ws, "d99"))).length, 100);
  });
});

describe("a workspace that is not empty", () => {
  test("is refused by default and left as it was", async () => {
    const ws = await emptyWs();
    await writeFile(join(ws, "left-over"), "x");
    const err = await clone(ws, f.base).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof TransferError);
    assert.equal(err.code, "WORKSPACE_NOT_EMPTY");
    assert.equal(err.kind, "infrastructure");
    assert.deepEqual(await readdir(ws), ["left-over"]);
  });

  test("a half-finished clone is refused too, and wipe replaces it with exactly one state", async () => {
    const ws = await emptyWs();
    await clone(ws, f.base);
    await writeFile(join(ws, "agent-file.txt"), "from the old run");
    await appendFile(join(ws, ".git", "config"), "[user]\n\tname = stale-run-marker\n");
    const outside = join(f.dir, `outside${n++}`);
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(ws, "link-out"));
    await assert.rejects(clone(ws, f.base), (e: unknown) => e instanceof TransferError && e.code === "WORKSPACE_NOT_EMPTY");
    const got = await clone(ws, f.base, { onNonEmpty: "wipe" });
    assert.equal(got.sha, f.base);
    assert.deepEqual((await readdir(ws)).sort(), [".git", "a.txt"]);
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep", "wipe does not follow symlinks");
    assert.ok(!(await readFile(join(ws, ".git", "config"), "utf8")).includes("stale-run-marker"));
  });
});

describe("verifyWorkspace reads the result without trusting the repo", () => {
  async function fresh(): Promise<string> {
    const ws = await emptyWs();
    await clone(ws, f.base);
    return ws;
  }
  const check = (ws: string, sha = f.base, branch: string | null = null) => verifyWorkspace(runner, { sha, branch, workDir: ws });
  const policy = (why: RegExp) => (e: unknown) => e instanceof TransferError && e.code === "CLONE_VERIFY_FAILED" && e.kind === "policy" && why.test(e.message);

  test("passes on a fresh clone", async () => { await check(await fresh()); });

  test("config that could run code is refused, and does not run", async () => {
    const ws = await fresh();
    const marker = join(f.dir, "fsmonitor-ran");
    await writeFile(join(f.dir, "fsm.sh"), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    await appendFile(join(ws, ".git", "config"), `[core]\n\tfsmonitor = ${join(f.dir, "fsm.sh")}\n[filter "x"]\n\tclean = touch ${marker}\n`);
    await assert.rejects(check(ws), policy(/config key/));
    assert.equal(await lstat(marker).then(() => true, () => false), false);
  });

  test("core.worktree and includes are refused", async () => {
    const ws = await fresh();
    await appendFile(join(ws, ".git", "config"), `[core]\n\tworktree = /etc\n`);
    await assert.rejects(check(ws), policy(/core\.worktree/));
    const ws2 = await fresh();
    await writeFile(join(f.dir, "inc.cfg"), "[core]\n\tfsmonitor = true\n");
    await appendFile(join(ws2, ".git", "config"), `[include]\n\tpath = ${join(f.dir, "inc.cfg")}\n`);
    await assert.rejects(check(ws2), policy(/include\.path/));
  });

  test("a .git that is a file with a gitdir line is refused", async () => {
    const ws = await emptyWs();
    await writeFile(join(ws, ".git"), "gitdir: /somewhere/else\n");
    await assert.rejects(check(ws), policy(/\.git is not a real directory/));
  });

  test("a .git that is a file (gitlink) or a symlink is refused", async () => {
    const ws = await emptyWs();
    await mkdir(join(f.dir, `real${n}`));
    await symlink(join(f.dir, `real${n}`), join(ws, ".git"));
    await assert.rejects(check(ws), policy(/\.git is not a real directory/));
  });

  test("HEAD moved by the agent, or a dirty tree, is refused", async () => {
    const ws = await fresh();
    const other = await commitIn(await workRepo(f, "mover"), "m.txt", "m\n");
    await assert.rejects(check(ws, other), policy(/HEAD is not the assigned/));
    await assert.rejects(check(ws, f.base, "kiln/t1"), policy(/expected branch/));
    await writeFile(join(ws, "a.txt"), "changed\n");
    await assert.rejects(check(ws), policy(/working tree/));
    await writeFile(join(ws, "a.txt"), "one\n");
    await writeFile(join(ws, "untracked"), "u");
    await assert.rejects(check(ws), policy(/working tree/));
  });
});

test("a docker failure shown as a non-zero exit is infrastructure, not content", async () => {
  const daemon = { exec: () => Promise.resolve({ exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from("Error response from daemon: container x is not running"), timedOut: false, truncated: false }) };
  const err = await verifyWorkspace(daemon, { sha: f.base, branch: null, workDir: "/work" }).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof TransferError);
  assert.equal(err.code, "EXEC_FAILED");
  assert.equal(err.kind, "infrastructure");
});

test("a failing runner is reported as an infrastructure error", async () => {
  const { WorkspaceError } = await import("../workspace/index.ts");
  const broken = { exec: () => Promise.reject(new WorkspaceError("DOCKER_UNAVAILABLE", "docker is gone")) };
  const err = await cloneWorkspace(f.project, broken, { sha: f.base, base: "main", workDir: await emptyWs() }).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof TransferError);
  assert.equal(err.code, "DOCKER_FAILED");
  assert.equal(err.kind, "infrastructure");
});
