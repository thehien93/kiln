import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import { runGit } from "./run.ts";
import { cleanup, commitFiles, initBare, plainGit, tmp } from "./test-helpers.ts";

const SECRET = "tok-9f8e7d6c5b4a-SECRET";

async function expectGitError(p: Promise<unknown>, code: string): Promise<GitError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof GitError, `expected GitError, got ${String(e)}`);
    assert.equal(e.code, code);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test("a hostile global config given through HOME does not reach runGit (control: plain git sees it)", async () => {
  const home = await tmp();
  const repo = await initBare(join(await tmp(), "r.git"));
  try {
    await writeFile(join(home, ".gitconfig"), "[user]\n\tname = hostile-global\n");
    const plain = await plainGit(["config", "--get", "user.name"], { HOME: home });
    assert.equal(plain.trim(), "hostile-global", "control: the hostile config must be live for plain git");
    const prev = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const r = await runGit(["config", "--get", "user.name"], { gitDir: repo, okExitCodes: [1] });
      assert.equal(r.exitCode, 1);
      assert.equal(r.stdout.length, 0);
    } finally {
      process.env["HOME"] = prev;
    }
  } finally {
    await cleanup(home, join(repo, ".."));
  }
});

test("hostile inherited git env (as when started from a git hook) is ignored", async () => {
  const dir = await tmp();
  const repo = await initBare(join(dir, "r.git"));
  await writeFile(join(dir, "evil.cfg"), "[user]\n\tname = evil-file\n");
  const hostile: Record<string, string> = {
    GIT_DIR: join(dir, "nowhere"),
    GIT_WORK_TREE: dir,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "evil-count",
    GIT_CONFIG_PARAMETERS: "'user.name=evil-params'",
    GIT_CONFIG_GLOBAL: join(dir, "evil.cfg"),
    GIT_CONFIG_NOSYSTEM: "0",
    GIT_EXEC_PATH: join(dir, "nowhere"),
    GIT_ALLOW_PROTOCOL: "ext",
  };
  const saved: Record<string, string | undefined> = {};
  try {
    for (const [k, v] of Object.entries(hostile)) { saved[k] = process.env[k]; process.env[k] = v; }
    const r = await runGit(["config", "--get", "user.name"], { gitDir: repo, okExitCodes: [1] });
    assert.equal(r.exitCode, 1, "no inherited value may leak in");
    const head = await runGit(["rev-parse", "--is-bare-repository"], { gitDir: repo });
    assert.equal(head.stdout.toString().trim(), "true");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await cleanup(dir);
  }
});

test("hooks in the repo do not run, and a hook-less control would have", async () => {
  const dir = await tmp();
  const repo = await initBare(join(dir, "r.git"));
  const marker = join(dir, "hook-ran");
  try {
    await mkdir(join(repo, "hooks"), { recursive: true });
    const hook = `#!/bin/sh\ntouch '${marker}'\n`;
    await writeFile(join(repo, "hooks", "reference-transaction"), hook, { mode: 0o755 });
    const sha = await commitFiles(repo, { a: "1" });
    await plainGit([`--git-dir=${repo}`, "update-ref", "refs/heads/control", sha], {});
    assert.ok(existsSync(marker), "control: plain git must trigger the hook");
    await cleanup(marker);
    await runGit(["update-ref", "refs/heads/viaRunGit", sha], { gitDir: repo });
    assert.ok(!existsSync(marker), "runGit must not run repo hooks");
  } finally {
    await cleanup(dir);
  }
});

test("errors carry code, exit status and trimmed stderr", async () => {
  const dir = await tmp();
  const repo = await initBare(join(dir, "r.git"));
  try {
    const e = await expectGitError(runGit(["rev-parse", "--verify", "refs/heads/nope"], { gitDir: repo }), "GIT_FAILED");
    assert.equal(e.exitCode, 128);
    assert.equal(e.stderr, e.stderr.trim());
    assert.match(e.stderr, /./);
  } finally {
    await cleanup(dir);
  }
});

test("per-call env never appears in an error", async () => {
  const dir = await tmp();
  const repo = await initBare(join(dir, "r.git"));
  try {
    // The shell that runs GIT_SSH_COMMAND reports 'command not found' with the value in stderr.
    const e = await expectGitError(
      runGit(["fetch", "--", "ssh://git@127.0.0.1/x.git"], {
        gitDir: repo, env: { GIT_SSH_COMMAND: `${SECRET}-cmd`, KILN_TOKEN: SECRET },
      }),
      "GIT_FAILED",
    );
    assert.match(e.stderr, /\*\*\*/, "the value was echoed by git and must have been replaced");
    for (const text of [e.message, e.stderr, e.stack ?? "", inspect(e), JSON.stringify(e)]) {
      assert.ok(!text.includes(SECRET), "secret leaked");
    }
  } finally {
    await cleanup(dir);
  }
});

test("callers cannot override isolation env", async () => {
  for (const key of ["HOME", "GIT_CONFIG_GLOBAL", "GIT_DIR", "PATH", "GIT_CONFIG_PARAMETERS"]) {
    await expectGitError(runGit(["--version"], { cwd: process.cwd(), env: { [key]: "x" } }), "INVALID_ARGUMENT");
  }
  await expectGitError(runGit(["--version"], { cwd: process.cwd(), env: { "BAD KEY": "x" } }), "INVALID_ARGUMENT");
  await expectGitError(runGit(["--version\0"], { cwd: process.cwd() }), "INVALID_ARGUMENT");
});

test("timeout and output limit stop git", async () => {
  const dir = await tmp();
  const repo = await initBare(join(dir, "r.git"));
  try {
    const big = await commitFiles(repo, { f: "x".repeat(200_000) });
    await expectGitError(runGit(["cat-file", "blob", `${big}:f`], { gitDir: repo, maxOutputBytes: 1000 }), "OUTPUT_LIMIT");
    await expectGitError(
      runGit(["-c", "alias.slow=!sleep 5", "slow"], { gitDir: repo, timeoutMs: 200 }),
      "TIMEOUT",
    );
  } finally {
    await cleanup(dir);
  }
});

test("a missing git binary is reported as SPAWN_FAILED without env details", async () => {
  const saved = process.env["PATH"];
  process.env["PATH"] = "/nonexistent-dir";
  try {
    const e = await expectGitError(runGit(["--version"], { cwd: process.cwd(), env: { KILN_TOKEN: SECRET } }), "SPAWN_FAILED");
    assert.ok(!inspect(e).includes(SECRET));
  } finally {
    process.env["PATH"] = saved;
  }
});
