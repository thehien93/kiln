import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { createProjectRepos, publish, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles, entry } from "../git/test-helpers.ts";
import { createSlot, destroySlot, execInContainer } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { TransferError, cloneWorkspace, transferCommits, verifyWorkspace } from "./index.ts";

const run = promisify(execFile);
const REF = "refs/heads/kiln/t1";
const DEST = "refs/kiln/incoming/t1";
let t: TestEnv;
let project: ProjectGit;
let base: string;
let slot: Slot;

before(async () => {
  t = await setupTestEnv();
  TMP = join(t.dir, "private");
  project = await createProjectRepos(join(t.dir, "project"));
  base = await commitFiles(project.engineGit, {
    "a.txt": "one\n",
    ".gitattributes": "* filter=evil\n",
    ".gitmodules": '[submodule "x"]\n\tpath = sub\n\turl = file:///etc\n',
    sub: entry("160000", "2".repeat(40)),
    "new\nline": "n\n",
    "abs-link": entry("120000", "/etc/passwd"),
  }, { branch: "main" });
  await publish(project, { base: "main" });
  // The mirror is owned by the host user; the container runs as another uid and only reads it.
  await run("chmod", ["-R", "a+rX", t.dir]);
  slot = await createSlot({
    projectId: `t${t.id}`, slotId: t.newSlotId(), mirrorPath: project.mirrorGit, env: {},
    allowlist: ["registry.npmjs.org:443"], image: t.image, labels: t.labels,
  });
}, { timeout: 25 * 60_000 });

after(async () => {
  if (slot) await destroySlot(slot.projectId, slot.slotId).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const sh = async (script: string): Promise<string> => {
  const r = await execInContainer(slot.runner, { args: ["sh", "-c", script] });
  assert.equal(r.exitCode, 0, r.stderr.toString());
  return r.stdout.toString("utf8");
};
let TMP = "";
const MIRROR_HASH = "find /mirror.git -type f | sort | xargs sha256sum | sha256sum";
let mirrorBefore = "";
const G = "git --git-dir=/work/.git --work-tree=/work -c core.hooksPath=/dev/null -c core.fsmonitor=false -c user.name=agent -c user.email=a@example.invalid";
const refsOf = async (): Promise<string> =>
  (await runGit(["for-each-ref", "--format=%(objectname) %(refname)"], { gitDir: project.engineGit })).stdout.toString();

describe("one real slot, two uids", () => {
  test("clone: the workspace is exactly the assigned SHA; hostile content is inert", async () => {
    mirrorBefore = (await sh(MIRROR_HASH)).trim();
    const uid = Number((await sh("id -u")).trim());
    assert.notEqual(uid, process.getuid?.(), "container and host run as different uids");
    const got = await cloneWorkspace(project, slot.runner, { sha: base, base: "main", branch: "kiln/t1" });
    assert.deepEqual(got, { sha: base, branch: "kiln/t1" });
    assert.equal((await sh(`${G} rev-parse HEAD`)).trim(), base);
    assert.equal((await sh("ls -A /work/sub | wc -l")).trim(), "0", "no submodule fetched");
    assert.equal((await sh("readlink /work/abs-link")).trim(), "/etc/passwd");
    assert.equal((await sh("test -d /work/.git && ! test -L /work/.git && echo real")).trim(), "real");
    await verifyWorkspace(slot.runner, { sha: base, branch: "kiln/t1" });
  });

  test("a second clone into the same volume is refused; wipe gives exactly one state", async () => {
    await sh("echo stale > /work/stale.txt");
    const err = await cloneWorkspace(project, slot.runner, { sha: base, base: "main" }).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof TransferError && err.code === "WORKSPACE_NOT_EMPTY" && err.kind === "infrastructure");
    assert.equal((await sh("cat /work/stale.txt")).trim(), "stale");
    const got = await cloneWorkspace(project, slot.runner, { sha: base, base: "main", branch: "kiln/t1", onNonEmpty: "wipe" });
    assert.equal(got.sha, base);
    assert.equal((await sh("ls -A /work | sort | tr '\\n' ' '")).includes("stale.txt"), false);
    await verifyWorkspace(slot.runner, { sha: base, branch: "kiln/t1" });
  });

  test("bundle: new commits from the container reach engine.git, descend from the assigned SHA", async () => {
    await sh("printf 'two\\n' > /work/b.bin && head -c 200000 /dev/urandom >> /work/b.bin");
    await sh(`${G} add -A && ${G} commit -q -m first`);
    await sh("echo three > /work/c.txt");
    await sh(`${G} add -A && ${G} commit -q -m second`);
    const tip = (await sh(`${G} rev-parse HEAD`)).trim();
    const got = await transferCommits(project, slot.runner, { ref: REF, assignedSha: base, destRef: DEST, expectedOldSha: null, tmpDir: TMP });
    assert.equal(got.unchanged, false);
    assert.equal(got.newSha, tip);
    assert.equal(got.commits.length, 2);
    assert.deepEqual(got.commits[0]?.parents, [base]);
    assert.equal(got.commits[1]?.sha, tip);
    assert.equal((await runGit(["rev-parse", DEST], { gitDir: project.engineGit })).stdout.toString().trim(), tip);
    // A second round with nothing new sends nothing.
    const again = await transferCommits(project, slot.runner, { ref: REF, assignedSha: tip, destRef: DEST, expectedOldSha: got.newSha, tmpDir: TMP });
    assert.equal(again.unchanged, true);
  });

  test("rejections through the real path leave engine.git unchanged and the runner usable", async () => {
    const before = await refsOf();
    // Too large: the stream is cut, the runner is killed and restarted by execInContainer.
    const big = await transferCommits(project, slot.runner, { ref: REF, assignedSha: base, destRef: "refs/kiln/incoming/big", expectedOldSha: null, tmpDir: TMP, limits: { maxBundleBytes: 1000 } })
      .then(() => undefined, (e: unknown) => e);
    assert.ok(big instanceof TransferError && big.code === "BUNDLE_TOO_LARGE" && big.kind === "policy", String(big));
    assert.equal((await sh("echo alive")).trim(), "alive");

    // The agent rewrites history to something unrelated.
    await sh(`${G} checkout -q --orphan other && echo x > /work/u.txt && ${G} add -A && ${G} commit -q -m unrelated && ${G} update-ref refs/heads/kiln/t1 HEAD`);
    const orphan = await transferCommits(project, slot.runner, { ref: REF, assignedSha: base, destRef: "refs/kiln/incoming/orphan", expectedOldSha: null, tmpDir: TMP })
      .then(() => undefined, (e: unknown) => e);
    assert.ok(orphan instanceof TransferError && orphan.code === "BUNDLE_NOT_DESCENDANT" && orphan.kind === "policy", String(orphan));

    // The agent corrupts an object that the bundle needs.
    await sh(`${G} checkout -q -f -B kiln/t1 ${base} && echo y > /work/v.txt && ${G} add -A && ${G} commit -q -m v`);
    const blob = (await sh(`${G} rev-parse HEAD:v.txt`)).trim();
    await sh(`f=/work/.git/objects/${blob.slice(0, 2)}/${blob.slice(2)}; test -f "$f" && chmod u+w "$f" && echo garbage > "$f"`);
    const corrupt = await transferCommits(project, slot.runner, { ref: REF, assignedSha: base, destRef: "refs/kiln/incoming/corrupt", expectedOldSha: null, tmpDir: TMP })
      .then(() => undefined, (e: unknown) => e);
    assert.ok(corrupt instanceof TransferError && corrupt.kind === "policy", String(corrupt));

    const after = await refsOf();
    assert.equal(after, before, "refs of engine.git are unchanged by every rejection");
  });

  test("I2 still holds after all this: the mirror is read-only and its files are the same as the host's", async () => {
    const r = await execInContainer(slot.runner, { args: ["sh", "-c", "touch /mirror.git/x"] });
    assert.notEqual(r.exitCode, 0);
    assert.equal((await sh(MIRROR_HASH)).trim(), mirrorBefore, "mirror.git is byte for byte what it was before the clone");
  });
});
