import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import {
  createProjectRepos, ensureInMirror, fetchBase, hasCommit, openProjectRepos, publish, resolveCommit,
} from "./project.ts";
import { changedPaths, patchId, readFileAt } from "./read.ts";
import { runGit } from "./run.ts";
import { cleanup, commitFiles, initBare, plainGit, tmp, writeExec } from "./test-helpers.ts";

const CHILD = new URL("./test-child.ts", import.meta.url).pathname;
const code = (c: string) => (e: unknown) => e instanceof GitError && e.code === c;

async function setup(): Promise<{ root: string; remote: string; sha: string; project: Awaited<ReturnType<typeof createProjectRepos>> }> {
  const root = await tmp();
  const remote = await initBare(join(root, "remote.git"));
  const sha = await commitFiles(remote, { "README.md": "hi" }, { branch: "main" });
  const project = await createProjectRepos(join(root, "proj"));
  return { root, remote, sha, project };
}

test("create is idempotent, opens, and ignores a hostile init template (control: plain init copies it)", async () => {
  const root = await tmp();
  try {
    const home = join(root, "home");
    const tpl = join(root, "tpl");
    await mkdir(join(tpl, "hooks"), { recursive: true });
    await writeExec(join(tpl, "hooks", "pre-receive"), "#!/bin/sh\nexit 0\n");
    await mkdir(home);
    await writeFile(join(home, ".gitconfig"), `[init]\n\ttemplateDir = ${tpl}\n`);
    await plainGit(["init", "--bare", "-q", join(root, "control.git")], { HOME: home });
    assert.ok(existsSync(join(root, "control.git", "hooks", "pre-receive")), "control: template must be live");

    const prev = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      const a = await createProjectRepos(join(root, "p"));
      const b = await createProjectRepos(join(root, "p"));
      assert.deepEqual(a, b);
      assert.ok(!existsSync(join(a.engineGit, "hooks", "pre-receive")));
      assert.deepEqual(await openProjectRepos(join(root, "p")), a);
    } finally {
      process.env["HOME"] = prev;
    }
  } finally {
    await cleanup(root);
  }
});

test("open refuses a repo whose own config redirects urls or adds drivers, and a missing repo", async () => {
  const root = await tmp();
  try {
    const p = await createProjectRepos(join(root, "p"));
    await appendFile(join(p.engineGit, "config"), '[url "/evil/"]\n\tinsteadOf = /ok/\n');
    await assert.rejects(openProjectRepos(join(root, "p")), code("REPO_UNSAFE"));
    await assert.rejects(openProjectRepos(join(root, "none")), code("REPO_UNSAFE"));
  } finally {
    await cleanup(root);
  }
});

test("hostile source repo: hooks, insteadOf and filter drivers do not run or redirect; global insteadOf is ignored", async () => {
  const { root, remote, sha, project } = await setup();
  try {
    const marker = join(root, "marker");
    await mkdir(join(remote, "hooks"), { recursive: true });
    for (const h of ["pre-auto-gc", "reference-transaction", "post-update", "pre-upload-pack"]) {
      await writeExec(join(remote, "hooks", h), `#!/bin/sh\ntouch '${marker}'\n`);
    }
    await appendFile(
      join(remote, "config"),
      `[url "/nonexistent/"]\n\tinsteadOf = ${remote}\n[filter "evil"]\n\tclean = touch '${marker}'\n\tsmudge = touch '${marker}'\n` +
        `[diff "evil"]\n\ttextconv = touch '${marker}'\n`,
    );
    const attrs = await commitFiles(remote, { ".gitattributes": "* filter=evil diff=evil\n", f: "one\n" }, { branch: "main", parent: sha });

    // A hostile global config that rewrites the remote to another repo with different content.
    const decoy = await initBare(join(root, "decoy.git"));
    const decoySha = await commitFiles(decoy, { decoy: "x" }, { branch: "main" });
    const home = join(root, "home");
    await mkdir(home);
    await writeFile(join(home, ".gitconfig"), `[url "${decoy}"]\n\tinsteadOf = ${remote}\n`);
    const plainFetch = join(root, "plain.git");
    await initBare(plainFetch);
    await plainGit([`--git-dir=${plainFetch}`, "fetch", "-q", remote, "+refs/heads/main:refs/heads/main"], { HOME: home });
    assert.equal((await plainGit([`--git-dir=${plainFetch}`, "rev-parse", "main"], {})).trim(), decoySha, "control: global insteadOf is live");

    const prev = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      assert.equal(await fetchBase(project, { url: remote, base: "main" }), attrs);
    } finally {
      process.env["HOME"] = prev;
    }
    assert.deepEqual(await changedPaths(project.engineGit, sha, attrs), [".gitattributes", "README.md", "f"]);
    assert.equal((await readFileAt(project.engineGit, attrs, "f")).toString(), "one\n");
    assert.ok(await patchId(project.engineGit, sha, attrs));
    await publish(project, { base: "main" });
    assert.ok(!existsSync(marker), "no hook or driver may run");
  } finally {
    await cleanup(root);
  }
});

test("hostile config inside engine.git (textconv, external diff) does not run in read operations (control: plain diff runs it)", async () => {
  const { root, project } = await setup();
  try {
    const marker = join(root, "marker");
    const a = await commitFiles(project.engineGit, { f: "one\n" }, { branch: "kiln/a" });
    const b = await commitFiles(project.engineGit, { f: "two\n" }, { parent: a, branch: "kiln/a" });
    await appendFile(join(project.engineGit, "config"), `[diff "evil"]\n\ttextconv = touch '${marker}'\n[diff]\n\texternal = touch '${marker}'\n`);
    await mkdir(join(project.engineGit, "info"), { recursive: true });
    await writeFile(join(project.engineGit, "info", "attributes"), "* diff=evil\n");
    await plainGit([`--git-dir=${project.engineGit}`, "diff", "--textconv", a, b], {});
    assert.ok(existsSync(marker), "control: plain git must run the driver");
    await cleanup(marker);
    await changedPaths(project.engineGit, a, b);
    await patchId(project.engineGit, a, b);
    await readFileAt(project.engineGit, b, "f");
    assert.ok(!existsSync(marker), "runGit based reads must not run drivers");
  } finally {
    await cleanup(root);
  }
});

test("fetchBase rejects odd refs and credential urls, and reports a missing branch", async () => {
  const { root, remote, project } = await setup();
  try {
    await assert.rejects(fetchBase(project, { url: remote, base: "--upload-pack=x" }), code("INVALID_ARGUMENT"));
    await assert.rejects(fetchBase(project, { url: remote, base: "a..b" }), code("INVALID_ARGUMENT"));
    await assert.rejects(fetchBase(project, { url: "https://u:p@example.com/r.git", base: "main" }), code("INVALID_ARGUMENT"));
    await assert.rejects(fetchBase(project, { url: remote, base: "nope" }), code("GIT_FAILED"));
    await assert.rejects(publish(project, { base: "-x" }), code("INVALID_ARGUMENT"));
  } finally {
    await cleanup(root);
  }
});

test("publish copies exactly the spec refspecs to the mirror", async () => {
  const { root, remote, sha, project } = await setup();
  try {
    await fetchBase(project, { url: remote, base: "main" });
    const k = await commitFiles(project.engineGit, { k: "1" }, { branch: "kiln/T-1" });
    const g = await commitFiles(project.engineGit, { g: "1" }, { branch: "kiln-grade/T-1" });
    await commitFiles(project.engineGit, { o: "1" }, { branch: "other/x" });
    await publish(project, { base: "main" });
    const refs = (await runGit(["for-each-ref", "--format=%(refname) %(objectname)"], { gitDir: project.mirrorGit })).stdout.toString().trim().split("\n").sort();
    assert.deepEqual(refs, [`refs/heads/kiln-grade/T-1 ${g}`, `refs/heads/kiln/T-1 ${k}`, `refs/heads/main ${sha}`]);
  } finally {
    await cleanup(root);
  }
});

test("hasCommit and ensureInMirror: present, absent, blob, publish-on-miss, still missing", async () => {
  const { root, remote, project } = await setup();
  try {
    const base = await fetchBase(project, { url: remote, base: "main" });
    await publish(project, { base: "main" });
    const next = await commitFiles(project.engineGit, { n: "1" }, { branch: "kiln/T-2" });
    assert.equal(await hasCommit(project.engineGit, next), true);
    assert.equal(await hasCommit(project.mirrorGit, next), false);
    assert.equal(await hasCommit(project.mirrorGit, "1".repeat(40)), false);
    const blob = (await runGit(["rev-parse", `${base}:README.md`], { gitDir: project.engineGit })).stdout.toString().trim();
    assert.equal(await hasCommit(project.engineGit, blob), false, "a blob is not a commit");
    await assert.rejects(hasCommit(project.mirrorGit, "HEAD"), code("INVALID_ARGUMENT"));

    await ensureInMirror(project, next, { base: "main" });
    assert.equal(await hasCommit(project.mirrorGit, next), true);
    await assert.rejects(ensureInMirror(project, "2".repeat(40), { base: "main" }), code("SHA_MISSING"));
    assert.equal(await resolveCommit(project.mirrorGit, "refs/heads/kiln/T-2"), next);
  } finally {
    await cleanup(root);
  }
});

test("odd file names survive changedPaths and readFileAt", async () => {
  const { root, project } = await setup();
  try {
    const names = ["with space", "new\nline", "-dash", "tab\there", "ünï"];
    const a = await commitFiles(project.engineGit, { keep: "1" });
    const files: Record<string, string | Record<string, string>> = { keep: "1", dir: { "-inner file": "x" } };
    for (const n of names) files[n] = `content of ${n}`;
    const b = await commitFiles(project.engineGit, files, { parent: a });
    const got = await changedPaths(project.engineGit, a, b);
    assert.deepEqual([...got].sort(), [...names, "dir/-inner file"].sort());
    for (const n of names) assert.equal((await readFileAt(project.engineGit, b, n)).toString(), `content of ${n}`);
    assert.equal((await readFileAt(project.engineGit, b, "dir/-inner file")).toString(), "x");
    await assert.rejects(readFileAt(project.engineGit, b, "absent"), code("GIT_FAILED"));
    await assert.rejects(readFileAt(project.engineGit, b, "../x"), code("INVALID_ARGUMENT"));
    await assert.rejects(readFileAt(project.engineGit, b, "with space", { maxBytes: 3 }), code("OUTPUT_LIMIT"));
  } finally {
    await cleanup(root);
  }
});

test("concurrent publishes from several processes and this one all succeed", async () => {
  const { root, remote, sha, project } = await setup();
  try {
    const dir = join(root, "proj");
    const kids = Array.from({ length: 5 }, () => new Promise<number | null>((res) => {
      const p = spawn(process.execPath, [CHILD, "publish", dir, remote], { stdio: ["ignore", "inherit", "inherit"] });
      p.on("close", res);
    }));
    const local = Array.from({ length: 3 }, () => publish(project, { base: "main" }).catch((e: unknown) => e));
    const codes = await Promise.all(kids);
    assert.deepEqual(codes, [0, 0, 0, 0, 0]);
    // A publish before the first fetch may legitimately find no base yet; none may fail on a lock.
    for (const r of await Promise.all(local)) {
      if (r instanceof Error) assert.ok(!/cannot lock ref|index\.lock|\.lock/.test(String(r)), String(r));
    }
    await publish(project, { base: "main" });
    assert.equal(await resolveCommit(project.mirrorGit, "refs/heads/main"), sha);
  } finally {
    await cleanup(root);
  }
});

test("files in the project dir are only the two repos and the lock", async () => {
  const root = await tmp();
  try {
    await createProjectRepos(join(root, "p"));
    const names = (await readdir(join(root, "p"))).filter((n) => !n.startsWith("git-lock.sqlite"));
    assert.deepEqual(names.sort(), ["engine.git", "mirror.git"]);
  } finally {
    await cleanup(root);
  }
});
