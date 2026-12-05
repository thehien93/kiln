import assert from "node:assert/strict";
import { readFile, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { runGit } from "../git/index.ts";
import { cleanup } from "../git/test-helpers.ts";
import { TransferError, isPolicyError, receiveBundle, sweepQuarantine } from "./index.ts";
import { REF, commitIn, makeBundle, makeFixture, snapshot, wgit, workRepo } from "./test-fixtures.ts";
import type { Fixture } from "./test-fixtures.ts";

const DEST = "refs/heads/kiln/t1";
let f: Fixture;
before(async () => { f = await makeFixture(); });
after(async () => { await cleanup(f.dir); });

const opts = (extra: object = {}) => ({ ref: REF, assignedSha: f.base, destRef: DEST, ...extra });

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

test("sweepQuarantine removes leftovers of a crash and nothing else", async () => {
  await runGit(["update-ref", "refs/kiln/quarantine/dead", f.base], { gitDir: f.project.engineGit });
  assert.equal(await sweepQuarantine(f.project), 1);
  const refs = (await runGit(["for-each-ref", "--format=%(refname)"], { gitDir: f.project.engineGit })).stdout.toString().trim();
  assert.equal(refs, "refs/heads/main");
});
