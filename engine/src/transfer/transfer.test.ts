import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { after, before, describe, test } from "node:test";
import { runGit } from "../git/index.ts";
import { cleanup } from "../git/test-helpers.ts";
import { TransferError, exportBundle, transferCommits } from "./index.ts";
import { checkPack, parseBundleHeader } from "./bundle.ts";
import { REF, commitIn, localRunner, makeFixture, snapshot, wgit, workRepo } from "./test-fixtures.ts";
import type { Fixture } from "./test-fixtures.ts";

let f: Fixture;
let runner: ReturnType<typeof localRunner>;
let tmpDir: string;
before(async () => {
  f = await makeFixture();
  await mkdir(join(f.dir, "home"));
  runner = localRunner(join(f.dir, "home"));
  tmpDir = join(f.dir, "private");
});
after(async () => { await cleanup(f.dir); });

const run = (work: string, extra: object = {}) =>
  transferCommits(f.project, runner, { ref: REF, assignedSha: f.base, destRef: "refs/kiln/incoming/t1", expectedOldSha: null, workDir: work, tmpDir, ...extra });
const reject = async (p: Promise<unknown>, code: string): Promise<TransferError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  assert.ok(e instanceof TransferError, String(e));
  assert.equal(e.code, code, e.message);
  return e;
};

describe("transferCommits from a workspace", () => {
  test("moves the new commits and removes the temp file", async () => {
    const work = await workRepo(f, "w1");
    const c1 = await commitIn(work, "x.txt", "1\n");
    const got = await run(work);
    assert.equal(got.unchanged, false);
    assert.equal(got.newSha, c1);
    assert.deepEqual(got.commits, [{ sha: c1, parents: [f.base] }]);
    assert.deepEqual(await readdir(tmpDir), [], "no bundle left behind");
    await runGit(["update-ref", "-d", "refs/kiln/incoming/t1"], { gitDir: f.project.engineGit });
  });

  test("nothing new means unchanged, no bundle, no ref written", async () => {
    const work = await workRepo(f, "w2");
    const before = await snapshot(f);
    const got = await run(work);
    assert.deepEqual([got.unchanged, got.newSha, got.commits], [true, f.base, []]);
    assert.equal(await snapshot(f), before);
  });

  test("the temp file is private: directory 0700, file 0600", async () => {
    const work = await workRepo(f, "w3");
    await commitIn(work, "x.txt", "1\n");
    const out = await exportBundle(runner, { ref: REF, assignedSha: f.base, workDir: work, tmpDir });
    try {
      assert.ok(out.path !== null);
      assert.equal((await stat(out.path)).mode & 0o777, 0o600);
      assert.equal((await stat(join(out.path, ".."))).mode & 0o777, 0o700);
      assert.equal((await stat(out.path)).size, out.bytes);
    } finally {
      await out.dispose();
    }
  });

  test("a bundle stream over the limit is cut off, rejected, and its file removed", async () => {
    const work = await workRepo(f, "w4");
    await commitIn(work, "r.bin", randomBytes(6000));
    const before = await snapshot(f);
    await reject(run(work, { limits: { maxBundleBytes: 1000 } }), "BUNDLE_TOO_LARGE");
    assert.deepEqual(await readdir(tmpDir), []);
    assert.equal(await snapshot(f), before);
  });

  test("a missing ref and a ref that is not a commit are policy errors", async () => {
    const work = await workRepo(f, "w5");
    const e = await reject(run(work, { ref: "refs/heads/kiln/nope" }), "BUNDLE_CREATE_FAILED");
    assert.equal(e.kind, "policy");
    const tree = await wgit(work, ["rev-parse", `${f.base}^{tree}`]);
    await mkdir(join(work, ".git", "refs", "heads", "kiln"), { recursive: true });
    await writeFile(join(work, ".git", "refs", "heads", "kiln", "tree"), `${tree}\n`);
    assert.equal((await reject(run(work, { ref: "refs/heads/kiln/tree" }), "BUNDLE_CREATE_FAILED")).kind, "policy");
  });

  test("a docker failure shown as a non-zero exit is infrastructure, so it is retried and not blocked", async () => {
    const daemon = { exec: () => Promise.resolve({ exitCode: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from("Error response from daemon: container x is not running"), timedOut: false, truncated: false }) };
    const e = await reject(exportBundle(daemon, { ref: REF, assignedSha: f.base, tmpDir }), "EXEC_FAILED");
    assert.equal(e.kind, "infrastructure");
  });

  test("a killed runner (137) or a full disk during bundle create is infrastructure; a plain git failure is policy", async () => {
    const fake = (exitCode: number, text: string) => ({
      exec: (o: { args: readonly string[] }) => Promise.resolve({
        exitCode: o.args.includes("rev-parse") ? 0 : exitCode, signal: null, truncated: false, timedOut: false,
        stdout: o.args.includes("rev-parse") ? Buffer.from(`${"b".repeat(40)}\n`) : Buffer.alloc(0),
        stderr: Buffer.from(`kiln-exec\n${text}`),
      }),
    });
    const go = (r: ReturnType<typeof fake>) => exportBundle(r, { ref: REF, assignedSha: f.base, tmpDir });
    assert.equal((await reject(go(fake(137, "")), "EXEC_FAILED")).kind, "infrastructure");
    assert.equal((await reject(go(fake(128, "fatal: write error: No space left on device")), "EXEC_FAILED")).kind, "infrastructure");
    assert.equal((await reject(go(fake(128, "fatal: bad object")), "BUNDLE_CREATE_FAILED")).kind, "policy");
    assert.deepEqual(await readdir(tmpDir), [], "no temp file left");
  });

  test("an agent that wrote .git (replace ref, alternates, bad config) cannot change what is accepted", async () => {
    const work = await workRepo(f, "w6");
    const real = await commitIn(work, "x.txt", "real\n");
    await wgit(work, ["checkout", "--quiet", "--orphan", "fake"]);
    const fake = await commitIn(work, "x.txt", "fake\n");
    await wgit(work, ["update-ref", `refs/replace/${real}`, fake]);
    await appendFile(join(work, ".git", "config"), "[core]\n\tfsmonitor = false\n[pack]\n\twindow = 0\n[uploadpack]\n\tpackObjectsHook = /bin/false\n");
    await mkdir(join(work, ".git", "info"), { recursive: true });
    await writeFile(join(work, ".git", "info", "grafts"), `${real} ${fake}\n`);
    const got = await run(work);
    assert.equal(got.newSha, real, "the real commit, as the replace ref is ignored");
    await runGit(["update-ref", "-d", "refs/kiln/incoming/t1"], { gitDir: f.project.engineGit });
  });

  test("an agent that rewrote history to something unrelated is rejected as a policy error and engine.git is unchanged", async () => {
    const work = await workRepo(f, "w7");
    await wgit(work, ["checkout", "--quiet", "--orphan", "x"]);
    await commitIn(work, "u.txt", "unrelated\n");
    await wgit(work, ["update-ref", REF, "HEAD"]);
    const before = await snapshot(f);
    const e = await reject(run(work), "BUNDLE_NOT_DESCENDANT");
    assert.equal(e.kind, "policy");
    assert.equal(await snapshot(f), before);
  });
});

describe("pack inspection", () => {
  // A hand-made pack with one REF_DELTA whose delta data claims a result of 1 TB from a few bytes.
  function bombPack(resultSize: number): Buffer {
    const varint = (n: number): number[] => { const o: number[] = []; do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; o.push(b); } while (n > 0); return o; };
    const delta = Buffer.from([...varint(5), ...varint(resultSize), 0x90, 0x05]);
    const z = deflateSync(delta);
    const head = [0x70 | (delta.length & 15)]; // type 7, size < 16
    const body = Buffer.concat([Buffer.from("PACK"), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1]), Buffer.from(head), Buffer.alloc(20, 1), z]);
    return Buffer.concat([body, createHash("sha1").update(body).digest()]);
  }

  test("a delta that claims a huge result is refused before git sees it", () => {
    const limits = { maxExpandedBytes: 1024 * 1024, maxObjects: 100 };
    assert.throws(() => checkPack(bombPack(1_000_000_000_000), 0, limits), (e: unknown) => e instanceof TransferError && e.code === "BUNDLE_EXPANSION");
    assert.deepEqual(checkPack(bombPack(100), 0, limits), { objects: 1, expandedBytes: 100 });
  });

  test("an object count over the limit is refused", () => {
    assert.throws(() => checkPack(bombPack(10), 0, { maxExpandedBytes: 1e9, maxObjects: 0 }), (e: unknown) => e instanceof TransferError && e.code === "BUNDLE_EXPANSION");
  });

  test("header parser refuses unknown capabilities, bad lines and a missing blank line", () => {
    const sha = "a".repeat(40);
    const ok = Buffer.from(`# v2 git bundle\n-${sha} note\n${sha} refs/heads/x\n\nPACK`);
    assert.deepEqual(parseBundleHeader(ok).refs, [{ sha, ref: "refs/heads/x" }]);
    assert.equal(parseBundleHeader(ok).packOffset, ok.length - 4);
    for (const bad of [
      "# v3 git bundle\n@filter=blob:none\n\n", "# v3 git bundle\n@object-format=sha256\n\n", "# v2 git bundle\n@object-format=sha1\n\n",
      `# v2 git bundle\n${sha}refs/heads/x\n\n`, `# v2 git bundle\n-${"g".repeat(40)}\n\n`, `# v2 git bundle\n${sha} refs/heads/x`, "PACK\n\n",
      `# v2 git bundle\n${sha} refs/heads/é\n\n`,
    ]) assert.throws(() => parseBundleHeader(Buffer.from(bad, "utf8")), (e: unknown) => e instanceof TransferError && e.code === "BUNDLE_MALFORMED", bad);
  });
});
