import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runGit } from "../git/index.ts";
import { cleanup } from "../git/test-helpers.ts";
import { TransferError, isPolicyError, receiveBundle, sweepQuarantine } from "./index.ts";
import { withLock } from "../git/index.ts";
import { REF, commitIn, makeBundle, makeFixture, snapshot, wgit, workRepo } from "./test-fixtures.ts";
import type { Fixture } from "./test-fixtures.ts";

const DEST = "refs/heads/kiln/t1";
let f: Fixture;
before(async () => { f = await makeFixture(); tmpDir = join(f.dir, "private"); });
after(async () => { await cleanup(f.dir); });

let tmpDir: string;
const opts = (extra: object = {}) => ({ ref: REF, assignedSha: f.base, destRef: DEST, expectedOldSha: null, tmpDir, ...extra });

async function rejects(file: string, code: string, extra: object = {}): Promise<TransferError> {
  const before = await snapshot(f);
  const err = await receiveBundle(f.project, file, opts(extra)).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof TransferError, `expected TransferError, got ${String(err)}`);
  assert.equal(err.code, code, err.message);
  assert.equal(isPolicyError(err), true);
  assert.equal(await snapshot(f), before, "engine.git must be unchanged by a rejected bundle");
  return err;
}

describe("a valid bundle", () => {
  test("is fetched into engine.git, tip and new commits are returned, quarantine is gone", async () => {
    const work = await workRepo(f, "ok");
    const c1 = await commitIn(work, "b.txt", "two\n", "one");
    const c2 = await commitIn(work, "dir/c.txt", "three\n", "two");
    const file = await makeBundle(f, work, "ok.bundle");
    const got = await receiveBundle(f.project, file, opts({ expectedOldSha: null }));
    assert.equal(got.newSha, c2);
    assert.deepEqual(got.commits, [{ sha: c1, parents: [f.base] }, { sha: c2, parents: [c1] }]);
    const head = (await runGit(["rev-parse", DEST], { gitDir: f.project.engineGit })).stdout.toString().trim();
    assert.equal(head, c2);
    const q = (await runGit(["for-each-ref", "refs/kiln/quarantine/"], { gitDir: f.project.engineGit })).stdout.toString();
    assert.equal(q, "");
    await runGit(["update-ref", "-d", DEST], { gitDir: f.project.engineGit });
  });

  test("a bundle that adds nothing is accepted with no new commits", async () => {
    const work = await workRepo(f, "same");
    const file = join(f.dir, "same.bundle");
    await wgit(work, ["bundle", "create", "--quiet", file, REF]);
    const got = await receiveBundle(f.project, file, opts({ destRef: "refs/kiln/incoming/x" }));
    assert.equal(got.newSha, f.base);
    assert.deepEqual(got.commits, []);
    await runGit(["update-ref", "-d", "refs/kiln/incoming/x"], { gitDir: f.project.engineGit });
  });

  test("destRef compare-and-swap: a moved ref is refused and nothing changes", async () => {
    const work = await workRepo(f, "cas");
    await commitIn(work, "b.txt", "x\n");
    const file = await makeBundle(f, work, "cas.bundle");
    const err = await receiveBundle(f.project, file, opts({ expectedOldSha: f.base })).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof TransferError);
    assert.equal(err.code, "DEST_REF_MOVED");
    assert.equal(err.kind, "infrastructure");
    const refs = (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir: f.project.engineGit })).stdout.toString();
    assert.ok(!refs.includes("kiln/t1") && !refs.includes("quarantine"));
  });

  test("destRef outside refs/heads/kiln/ and refs/kiln/ is refused", async () => {
    const work = await workRepo(f, "dest");
    await commitIn(work, "b.txt", "x\n");
    const file = await makeBundle(f, work, "dest.bundle");
    await assert.rejects(receiveBundle(f.project, file, opts({ destRef: "refs/heads/main" })), /destRef/);
    await assert.rejects(receiveBundle(f.project, file, opts({ destRef: "refs/kiln/quarantine/x" })), /destRef/);
  });
});

describe("a rejected bundle leaves engine.git unchanged", () => {
  test("a strange ref name", async () => {
    const work = await workRepo(f, "strange");
    await commitIn(work, "b.txt", "x\n");
    await wgit(work, ["branch", "evil-ref"]);
    const file = await makeBundle(f, work, "strange.bundle", { ref: "refs/heads/evil-ref" });
    await rejects(file, "BUNDLE_REFS");
  });

  test("two refs, a replace ref among them", async () => {
    const work = await workRepo(f, "two");
    const c = await commitIn(work, "b.txt", "x\n");
    await wgit(work, ["update-ref", `refs/replace/${f.base}`, c]);
    const file = join(f.dir, "two.bundle");
    await wgit(work, ["bundle", "create", "--quiet", file, REF, `refs/replace/${f.base}`, `^${f.base}`]);
    await rejects(file, "BUNDLE_REFS");
  });

  test("history that does not connect to the assigned SHA", async () => {
    const work = await workRepo(f, "orphan");
    await wgit(work, ["checkout", "--quiet", "--orphan", "other"]);
    await commitIn(work, "z.txt", "unrelated\n");
    await wgit(work, ["update-ref", REF, "HEAD"]);
    const file = await makeBundle(f, work, "orphan.bundle", { exclude: [] });
    await rejects(file, "BUNDLE_NOT_DESCENDANT");
  });

  test("a history that holds a sibling of the assigned SHA, not the SHA", async () => {
    const work = await workRepo(f, "sibling");
    await wgit(work, ["checkout", "--quiet", "--orphan", "sib"]);
    await commitIn(work, "s.txt", "s\n");
    const sibling = await wgit(work, ["rev-parse", "HEAD"]);
    await commitIn(work, "t.txt", "t\n");
    await wgit(work, ["update-ref", REF, "HEAD"]);
    const file = await makeBundle(f, work, "sibling.bundle", { exclude: [] });
    assert.notEqual(sibling, f.base);
    await rejects(file, "BUNDLE_NOT_DESCENDANT");
  });

  test("a truncated file", async () => {
    const work = await workRepo(f, "trunc");
    await commitIn(work, "big.bin", Buffer.from(Array.from({ length: 20000 }, (_, i) => (i * 31) % 251)));
    const file = await makeBundle(f, work, "trunc.bundle");
    const size = (await stat(file)).size;
    for (const cut of [size - 1, Math.floor(size / 2), 30]) {
      const part = join(f.dir, `trunc-${cut}.bundle`);
      await writeFile(part, (await readFile(file)).subarray(0, cut));
      await rejects(part, "BUNDLE_MALFORMED");
    }
    await truncate(file, 0);
    await rejects(file, "BUNDLE_MALFORMED");
  });

  test("a prerequisite that engine.git does not have", async () => {
    const work = await workRepo(f, "prereq");
    const mid = await commitIn(work, "b.txt", "x\n");
    await commitIn(work, "c.txt", "y\n");
    const file = await makeBundle(f, work, "prereq.bundle", { exclude: [mid] });
    await rejects(file, "BUNDLE_PREREQUISITES");
  });

  test("a bundle over the size limit", async () => {
    const work = await workRepo(f, "large");
    await commitIn(work, "r.bin", Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 131 + 17) % 256)));
    const file = await makeBundle(f, work, "large.bundle");
    await rejects(file, "BUNDLE_TOO_LARGE", { limits: { maxBundleBytes: 500 } });
  });

  test("a small bundle that expands hugely", async () => {
    const work = await workRepo(f, "bomb");
    await commitIn(work, "zeros.bin", Buffer.alloc(24 * 1024 * 1024));
    const file = await makeBundle(f, work, "bomb.bundle");
    assert.ok((await stat(file)).size < 200 * 1024, "the bundle itself must be small");
    await rejects(file, "BUNDLE_EXPANSION", { limits: { maxExpandedBytes: 8 * 1024 * 1024 } });
    const ok = await receiveBundle(f.project, file, opts({ destRef: "refs/kiln/incoming/bomb" }));
    assert.equal(ok.commits.length, 1, "the same bundle passes under the default limit");
    await runGit(["update-ref", "-d", "refs/kiln/incoming/bomb"], { gitDir: f.project.engineGit });
  });

  test("a commit that fails fsck (no author)", async () => {
    const work = await workRepo(f, "corrupt");
    const tree = await wgit(work, ["rev-parse", `${f.base}^{tree}`]);
    const body = `tree ${tree}\nparent ${f.base}\ncommitter x <x@example.invalid> 1 +0000\n\nno author\n`;
    const bad = await wgit(work, ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], body);
    await wgit(work, ["update-ref", REF, bad]);
    const file = await makeBundle(f, work, "corrupt.bundle");
    await rejects(file, "BUNDLE_OBJECTS_INVALID");
  });

  test("flipped bytes inside the pack", async () => {
    const work = await workRepo(f, "flip");
    await commitIn(work, "b.txt", "some content\n".repeat(50));
    const file = await makeBundle(f, work, "flip.bundle");
    const data = await readFile(file);
    data[data.length - 40] = data[data.length - 40]! ^ 0xff;
    const bad = join(f.dir, "flip-bad.bundle");
    await writeFile(bad, data);
    await rejects(bad, "BUNDLE_MALFORMED");
  });

  test("not a bundle at all, and a file that is not a regular file", async () => {
    const junk = join(f.dir, "junk.bundle");
    await writeFile(junk, "hello\n");
    await rejects(junk, "BUNDLE_MALFORMED");
    const err = await receiveBundle(f.project, f.dir, opts()).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof TransferError && err.code === "TEMP_FILE_FAILED" && err.kind === "infrastructure");
  });
});

describe("provenance: everything the bundle adds must be in its own pack", () => {
  async function foreign(name: string): Promise<{ work: string; other: string }> {
    const work = await workRepo(f, name);
    const other = await commitIn(work, "secret.txt", `other task ${name}\n`);
    await runGit(["fetch", "--quiet", "--", work, `${other}:refs/heads/kiln/other-${name}`], { gitDir: f.project.engineGit });
    await wgit(work, ["checkout", "--quiet", "-B", "kiln/t1", f.base]);
    return { work, other };
  }

  test("an empty pack that names a commit engine.git already has (another task's) as its tip", async () => {
    const { other } = await foreign("empty");
    const empty = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])]);
    const pack = Buffer.concat([empty, createHash("sha1").update(empty).digest()]);
    const file = join(f.dir, "empty-pack.bundle");
    await writeFile(file, Buffer.concat([Buffer.from(`# v2 git bundle\n-${f.base} x\n${other} ${REF}\n\n`), pack]));
    await rejects(file, "BUNDLE_OBJECTS_INVALID");
  });

  test("a new commit whose tree is another task's tree, left out of the pack", async () => {
    const { work, other } = await foreign("tree");
    const tree = await wgit(work, ["rev-parse", `${other}^{tree}`]);
    const c = await wgit(work, ["commit-tree", tree, "-p", f.base, "-m", `reuse ${other}`]);
    await wgit(work, ["update-ref", REF, c]);
    // A pack of just the commit: its tree is left out because engine.git "already has" it.
    const packed = await runGit(["--git-dir", join(work, ".git"), "pack-objects", "--stdout", "-q"], { cwd: work, input: `${c}\n` });
    const file = join(f.dir, "tree.bundle");
    await writeFile(file, Buffer.concat([Buffer.from(`# v2 git bundle\n-${f.base} x\n${c} ${REF}\n\n`), packed.stdout]));
    const err = await rejects(file, "BUNDLE_OBJECTS_INVALID");
    assert.match(err.message, /not in the bundle's pack/);
  });

  test("a merge with a foreign commit that the pack leaves out", async () => {
    const { work, other } = await foreign("merge");
    const mine = await commitIn(work, "mine.txt", "mine\n");
    const tree = await wgit(work, ["rev-parse", `${mine}^{tree}`]);
    const m = await wgit(work, ["commit-tree", tree, "-p", mine, "-p", other, "-m", "merge"]);
    await wgit(work, ["update-ref", REF, m]);
    const file = await makeBundle(f, work, "merge.bundle", { exclude: [f.base, other] });
    await rejects(file, "BUNDLE_OBJECTS_INVALID");
  });

  test("a normal bundle whose blobs repeat old content still passes", async () => {
    const work = await workRepo(f, "repeat");
    await commitIn(work, "a2.txt", "one\n");
    const got = await receiveBundle(f.project, await makeBundle(f, work, "repeat.bundle"), opts({ destRef: "refs/kiln/incoming/repeat" }));
    assert.equal(got.commits.length, 1);
    await runGit(["update-ref", "-d", "refs/kiln/incoming/repeat"], { gitDir: f.project.engineGit });
  });
});

describe("errors are classified by who caused them", () => {
  test("a timeout while git indexes the hostile pack is policy", async () => {
    const work = await workRepo(f, "slow");
    await commitIn(work, "s.txt", "s\n");
    const file = await makeBundle(f, work, "slow.bundle");
    const e = await rejects(file, "BUNDLE_PROCESSING_LIMIT", { limits: { timeoutMs: 1 } });
    assert.equal(e.kind, "policy");
  });

  test("a lock timeout is an infrastructure TransferError, and nothing changes", async () => {
    const work = await workRepo(f, "locked");
    await commitIn(work, "l.txt", "l\n");
    const file = await makeBundle(f, work, "locked.bundle");
    const before = await snapshot(f);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const holder = withLock(f.project.lockPath, async () => { entered(); await held; });
    await inside;
    const err = await receiveBundle(f.project, file, opts({ limits: { lockTimeoutMs: 200 } })).then(() => undefined, (e: unknown) => e);
    release();
    await holder;
    assert.ok(err instanceof TransferError);
    assert.equal(err.code, "ENGINE_GIT_FAILED");
    assert.equal(err.kind, "infrastructure");
    assert.match(err.message, /LOCK_TIMEOUT/);
    assert.equal(await snapshot(f), before);
  });
});

test("expectedOldSha: a destRef that moved in between is refused and not changed", async () => {
  const work = await workRepo(f, "moved");
  await commitIn(work, "m.txt", "m\n");
  const file = await makeBundle(f, work, "moved.bundle");
  const dest = "refs/kiln/incoming/moved";
  const first = await receiveBundle(f.project, file, opts({ destRef: dest }));
  const err = await receiveBundle(f.project, file, opts({ destRef: dest })).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof TransferError && err.code === "DEST_REF_MOVED", String(err));
  const now = (await runGit(["rev-parse", dest], { gitDir: f.project.engineGit })).stdout.toString().trim();
  assert.equal(now, first.newSha);
  await receiveBundle(f.project, file, opts({ destRef: dest, expectedOldSha: first.newSha }));
  await runGit(["update-ref", "-d", dest], { gitDir: f.project.engineGit });
});

test("sweepQuarantine removes quarantine refs, stale temp dirs and temp packs, and nothing else", async () => {
  await runGit(["update-ref", "refs/kiln/quarantine/dead", f.base], { gitDir: f.project.engineGit });
  await mkdir(join(tmpDir, "kiln-recv-dead"), { recursive: true });
  await writeFile(join(tmpDir, "kiln-recv-dead", "hostile.pack"), "x");
  await mkdir(join(tmpDir, "kiln-bundle-dead"), { recursive: true });
  await mkdir(join(tmpDir, "keep-me"), { recursive: true });
  const packDir = join(f.project.engineGit, "objects", "pack");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(packDir, "tmp_pack_abc123"), "partial");
  await writeFile(join(packDir, "pack-keep.idx"), "real");
  await mkdir(join(tmpDir, "kiln-recv-fresh"));
  const old = new Date(Date.now() - 3_600_000);
  await utimes(join(tmpDir, "kiln-recv-dead"), old, old);
  await utimes(join(tmpDir, "kiln-bundle-dead"), old, old);
  await utimes(join(packDir, "tmp_pack_abc123"), old, old);
  // Only stale leftovers while other transfers may run...
  assert.deepEqual(await sweepQuarantine(f.project, { tmpDir, olderThanMs: 60_000 }), { refs: 1, dirs: 2, packs: 1 });
  assert.ok((await readdir(tmpDir)).includes("kiln-recv-fresh"));
  // ...and everything at engine start.
  assert.deepEqual(await sweepQuarantine(f.project, { tmpDir }), { refs: 0, dirs: 1, packs: 0 });
  assert.deepEqual((await readdir(tmpDir)).sort(), ["keep-me"]);
  assert.ok((await readdir(packDir)).includes("pack-keep.idx"));
  const refs = (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir: f.project.engineGit })).stdout.toString();
  assert.ok(!refs.includes("quarantine"));
});
