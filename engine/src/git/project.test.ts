import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import {
  createProjectRepos, ensureInMirror, fetchBase, hasCommit, isReachable, openProjectRepos, publish, resolveCommit,
} from "./project.ts";
import { changedPaths, patchId, readFileAt } from "./read.ts";
import { runGit } from "./run.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { withLock } from "./lock.ts";
import { cleanup, commitFiles, entry, initBare, plainGit, tmp, writeExec } from "./test-helpers.ts";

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
    await fetchBase(project, { url: remote, base: "main" });
    const local = Array.from({ length: 3 }, () => publish(project, { base: "main" }));
    const codes = await Promise.all(kids);
    assert.deepEqual(codes, [0, 0, 0, 0, 0]);
    await Promise.all(local); // any error from a concurrent publish fails the test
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

async function refNames(gitDir: string): Promise<string[]> {
  const r = await runGit(["for-each-ref", "--format=%(refname)"], { gitDir });
  return r.stdout.toString().trim().split("\n").filter((x) => x !== "").sort();
}

async function whileLockHeld<T>(lockPath: string, start: () => Promise<T>, observe: () => Promise<void>): Promise<T> {
  let release!: () => void;
  let held!: () => void;
  const heldP = new Promise<void>((r) => { held = r; });
  const gate = new Promise<void>((r) => { release = r; });
  const holder = withLock(lockPath, async () => { held(); await gate; });
  await heldP;
  // Started outside the holder's callback, so it cannot inherit the hold.
  const op = start();
  let settled = false;
  op.then(() => { settled = true; }, () => { settled = true; });
  await sleep(400);
  assert.equal(settled, false, "operation finished while another holder had the lock");
  await observe();
  release();
  await holder;
  return await op;
}

test("publish and fetchBase wait for the project lock and only then change a repo", async () => {
  const { root, remote, project } = await setup();
  try {
    await whileLockHeld(
      project.lockPath,
      () => fetchBase(project, { url: remote, base: "main" }),
      async () => assert.deepEqual(await refNames(project.engineGit), [], "engine.git changed under the lock"),
    );
    assert.deepEqual(await refNames(project.engineGit), ["refs/heads/main"]);
    await commitFiles(project.engineGit, { k: "1" }, { branch: "kiln/T-9" });
    await whileLockHeld(
      project.lockPath,
      () => publish(project, { base: "main" }),
      async () => assert.deepEqual(await refNames(project.mirrorGit), [], "mirror.git changed under the lock"),
    );
    assert.deepEqual(await refNames(project.mirrorGit), ["refs/heads/kiln/T-9", "refs/heads/main"]);
  } finally {
    await cleanup(root);
  }
});

test("publish prunes deleted kiln/* and kiln-grade/* refs and nothing else", async () => {
  const { root, remote, project } = await setup();
  try {
    await fetchBase(project, { url: remote, base: "main" });
    await commitFiles(project.engineGit, { a: "1" }, { branch: "kiln/a" });
    await commitFiles(project.engineGit, { b: "1" }, { branch: "kiln/b" });
    await commitFiles(project.engineGit, { g: "1" }, { branch: "kiln-grade/g" });
    await publish(project, { base: "main" });
    await commitFiles(project.mirrorGit, { m: "1" }, { branch: "mirror-only" });
    await runGit(["update-ref", "-d", "refs/heads/kiln/a"], { gitDir: project.engineGit });
    await runGit(["update-ref", "-d", "refs/heads/kiln-grade/g"], { gitDir: project.engineGit });
    await publish(project, { base: "main" });
    assert.deepEqual(await refNames(project.mirrorGit), ["refs/heads/kiln/b", "refs/heads/main", "refs/heads/mirror-only"]);
  } finally {
    await cleanup(root);
  }
});

test("ensureInMirror needs a branch that reaches the commit, not just the object", async () => {
  const { root, remote, project } = await setup();
  try {
    await fetchBase(project, { url: remote, base: "main" });
    await publish(project, { base: "main" });
    // An object in the mirror with no ref: present, but not fetchable.
    const dangling = await commitFiles(project.mirrorGit, { d: "1" });
    assert.equal(await hasCommit(project.mirrorGit, dangling), true);
    assert.equal(await isReachable(project.mirrorGit, dangling), false);
    await assert.rejects(ensureInMirror(project, dangling, { base: "main" }), code("SHA_MISSING"));
    // The same commit made reachable in engine.git gets published, and then passes.
    assert.equal(await commitFiles(project.engineGit, { d: "1" }, { branch: "kiln/T-5" }), dangling);
    await ensureInMirror(project, dangling, { base: "main" });
    assert.ok((await refNames(project.mirrorGit)).includes("refs/heads/kiln/T-5"));
  } finally {
    await cleanup(root);
  }
});

test("engine-owned namespaces cannot be a base branch; resolveCommit validates its ref", async () => {
  const { root, remote, sha, project } = await setup();
  try {
    for (const base of ["kiln/x", "kiln-grade/y", "kiln"]) {
      await assert.rejects(fetchBase(project, { url: remote, base }), code("INVALID_ARGUMENT"));
      await assert.rejects(publish(project, { base }), code("INVALID_ARGUMENT"));
    }
    await assert.rejects(fetchBase(project, { url: "ssh://-oProxyCommand=x/r", base: "main" }), code("INVALID_ARGUMENT"));
    for (const ref of ["--all", "-x", "HEAD", "main", "refs/heads/a..b", "refs/heads/x y", ""]) {
      await assert.rejects(resolveCommit(project.engineGit, ref), code("INVALID_ARGUMENT"));
    }
    await fetchBase(project, { url: remote, base: "main" });
    assert.equal(await resolveCommit(project.engineGit, "refs/heads/main"), sha);
    assert.equal(await resolveCommit(project.engineGit, sha), sha);
  } finally {
    await cleanup(root);
  }
});

test("changedPaths reports both the old and the new path for every kind of change", async () => {
  const { root, project } = await setup();
  try {
    const g = project.engineGit;
    const same = "line one\nline two\nline three\nline four\nline five\n";
    const wf = "name: deploy\non: push\njobs:\n  a:\n    runs-on: ubuntu-24.04\n";
    const a = await commitFiles(g, {
      ".github": { workflows: { "ci.yml": same } },
      src: { "deploy.yml": wf },
      "readme.md": "readme body\nsecond line\nthird line\n",
      "run.sh": "#!/bin/sh\necho hi\n",
      link: entry("120000", "target-a"),
      sub: entry("160000", "a".repeat(40)),
      copyme: same + "extra\n",
      typechg: "plain file\n",
    });
    const b = await commitFiles(g, {
      ".github": { workflows: { "deploy.yml": wf } }, // moved into workflows
      src: { "ci.yml": same }, // moved out of workflows
      "README.md": "readme body\nsecond line\nthird line\n", // case-only rename
      "run.sh": entry("100755", "#!/bin/sh\necho hi\n"), // mode only
      link: entry("120000", "target-b"), // symlink retargeted
      newlink: entry("120000", "target-a"),
      sub: entry("160000", "b".repeat(40)), // gitlink moved
      sub2: entry("160000", "c".repeat(40)),
      copyme: same + "extra\n",
      copyme2: same + "extra\n", // copy
      typechg: entry("120000", "somewhere"), // file became a symlink
    }, { parent: a });
    const got = await changedPaths(g, a, b);
    const want = [
      ".github/workflows/ci.yml", "src/ci.yml", "src/deploy.yml", ".github/workflows/deploy.yml",
      "readme.md", "README.md", "run.sh", "link", "newlink", "sub", "sub2", "copyme2", "typechg",
    ];
    assert.deepEqual([...got].sort(), [...want].sort());
  } finally {
    await cleanup(root);
  }
});
