import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createArgs, openSlot } from "../workspace/index.ts";
import { nameFor } from "./docker-run.ts";
import type { RunCtx } from "./docker-run.ts";
import { ExportRejectedError, VerifyInfraError } from "./errors.ts";
import { assertVerifyId } from "./input.ts";
import { MAX_GUARDED_FILES, planGraderFiles } from "./grader-files.ts";
import { MAX_GUARD_MOUNT_BYTES, MAX_VOLUME_NAME_BYTES, guardMountArgBytes, guardMountsBytes } from "./mount-budget.ts";
import { verifyHead } from "./run.ts";
import type { VerifyOptions } from "./run.ts";
import { guardMounts } from "./steps.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

// L124: each guarded file is a --mount argument that holds its path twice, and the names are the head's. 2048 paths of 1000 bytes
// already gave `spawn E2BIG` (a plain Error, so infra) in the review. The export caps the bytes, as policy, before any container.
const MACOS_ARG_MAX = 1048576;
let fx: Fixture;
let dir: string;
const calls = async (): Promise<string[]> => (await readFile(join(dir, "calls.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);
before(async () => {
  fx = await buildFixture();
  dir = fx.dir;
  await writeFile(join(dir, "docker-log"), `#!/bin/sh\necho "$@" >> ${dir}/calls.txt\nexit 1\n`);
  await chmod(join(dir, "docker-log"), 0o755);
});
after(async () => { await fx.cleanup(); });

const argvBytes = (args: readonly string[]): number => args.reduce((n, a) => n + Buffer.byteLength(a) + 1 + 8, 0);
const spec = (guarded: readonly string[]) => ({
  name: "n", image: "i", network: "none", labels: {}, secrets: [] as string[],
  mounts: guardMounts({ checkout: "c", evidence: "e", grader: "g".repeat(MAX_VOLUME_NAME_BYTES), writable: [], guarded }),
});

test("the estimate is exactly what createArgs puts on the command line for the guarded mounts, at the longest volume name", () => {
  for (const len of [1, 100, 1000, 3900]) {
    const p = "a".repeat(len);
    assert.equal(argvBytes(createArgs(spec([p]), false)) - argvBytes(createArgs(spec([]), false)), guardMountArgBytes(p), `path of ${len} bytes`);
  }
  const p = "日".repeat(100);
  assert.equal(guardMountArgBytes(p), guardMountArgBytes("a".repeat(300)), "bytes, not characters");
  assert.ok(argvBytes(createArgs(spec([]), false)) + MAX_GUARD_MOUNT_BYTES < MACOS_ARG_MAX - 128 * 1024, "the whole line at the limit leaves room for the environment under 1 MiB (macOS)");
});

test("MAX_VOLUME_NAME_BYTES is the byte length of the longest grader volume name that the real validators allow (L111)", () => {
  // The longest project id, slot id and verify id that openSlot and assertVerifyId accept: 41 characters each (the patterns allow one
  // more character than that and refuse it, checked here), so the name comes from the validators and not from the constant.
  const id41 = `a${"b".repeat(40)}`;
  const slot = openSlot(id41, id41);
  assert.throws(() => openSlot(`${id41}b`, id41), /projectId must match/);
  assert.throws(() => openSlot(id41, `${id41}b`), /slotId must match/);
  assert.equal(assertVerifyId(id41), id41);
  assert.throws(() => assertVerifyId(`${id41}b`), /verifyId must match/);
  const name = nameFor({ id: id41, slot } as RunCtx, "grader");
  assert.equal(Buffer.byteLength(name), MAX_VOLUME_NAME_BYTES);
});

test("2048 paths of 1000 bytes, which the review showed to give E2BIG, are over the limit; 2048 average-sized names are not", () => {
  assert.ok(guardMountsBytes(Array.from({ length: MAX_GUARDED_FILES }, () => "a".repeat(1000))) > MAX_GUARD_MOUNT_BYTES);
  assert.ok(guardMountsBytes(Array.from({ length: MAX_GUARDED_FILES }, () => "a".repeat(70))) <= MAX_GUARD_MOUNT_BYTES);
});

const git = (args: string[], input?: string): string => execFileSync("git", ["--git-dir", fx.project.engineGit, ...args], { encoding: "utf8", input }).trim();
/** `count` files of one long path under bulk/, built with git plumbing (the paths are longer than a macOS path can be). */
function commitBulk(count: number, chain: number): string {
  const blob = git(["hash-object", "-w", "--stdin"], "x\n");
  let tree = git(["mktree"], Array.from({ length: count }, (_, i) => `100644 blob ${blob}\tf${String(i).padStart(6, "0")}\n`).join(""));
  for (let i = chain - 1; i >= 0; i--) tree = git(["mktree"], `040000 tree ${tree}\t${String(i).padStart(3, "0")}${"x".repeat(240)}\n`);
  const root = git(["mktree"], `${git(["ls-tree", fx.sha])}\n040000 tree ${tree}\tbulk\n`);
  return git(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", root, "-p", fx.sha, "-m", "bulk"]);
}
const bulkPath = (chain: number): string => `bulk/${Array.from({ length: chain }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(240)}`).join("/")}/f000000`;

test("the bytes of the mounts: exactly the limit is accepted, one byte less is refused, and a caller cannot raise it", async () => {
  const g = await planGraderFiles({ project: fx.project, sha: fx.sha });
  const t = guardMountsBytes(g.mounts);
  assert.equal((await planGraderFiles({ project: fx.project, sha: fx.sha, maxMountBytes: t })).mounts.length, g.mounts.length);
  await assert.rejects(planGraderFiles({ project: fx.project, sha: fx.sha, maxMountBytes: t - 1 }), (e: unknown) => e instanceof ExportRejectedError && /docker arguments, more than the/.test(e.message));
  const over = commitBulk(Math.ceil(MAX_GUARD_MOUNT_BYTES / guardMountArgBytes(bulkPath(15))) + 1, 15);
  await assert.rejects(planGraderFiles({ project: fx.project, sha: over, projectGuardrails: ["bulk/**"], maxMountBytes: 10 ** 9 }), ExportRejectedError, "a higher value is capped at the default");
});

test("the default limit with 3,600-byte names: the most that fits is accepted, one more file is refused", async () => {
  const base = guardMountsBytes((await planGraderFiles({ project: fx.project, sha: fx.sha, projectGuardrails: ["bulk/**"] })).mounts);
  const each = guardMountArgBytes(bulkPath(15));
  assert.ok(Buffer.byteLength(bulkPath(15)) > 3600);
  const fit = Math.floor((MAX_GUARD_MOUNT_BYTES - base) / each);
  assert.ok(fit > 50 && fit < 200, `${fit} files`);
  const ok = await planGraderFiles({ project: fx.project, sha: commitBulk(fit, 15), projectGuardrails: ["bulk/**"] });
  assert.ok(guardMountsBytes(ok.mounts) <= MAX_GUARD_MOUNT_BYTES);
  assert.ok(guardMountsBytes(ok.mounts) + each > MAX_GUARD_MOUNT_BYTES, "one more file would not fit");
  await assert.rejects(planGraderFiles({ project: fx.project, sha: commitBulk(fit + 1, 15), projectGuardrails: ["bulk/**"] }), (e: unknown) => e instanceof ExportRejectedError && /docker arguments, more than the 786432 that are allowed/.test(e.message));
});

const opts = (over: Partial<VerifyOptions>): VerifyOptions => ({
  slot: openSlot("p1", "s1", { bin: join(dir, "docker-log") }), project: fx.project, sha: fx.sha, image: "img:none",
  commands: { setupInstall: "true", verify: "scripts/verify" }, writablePaths: ["test-results"], projectGuardrails: ["bulk/**"], ...over,
});

test("a head over the limit fails at stage export (policy) and not one docker call was made; one file under it reaches docker", async () => {
  const base = guardMountsBytes((await planGraderFiles({ project: fx.project, sha: fx.sha, projectGuardrails: ["bulk/**"] })).mounts);
  const fit = Math.floor((MAX_GUARD_MOUNT_BYTES - base) / guardMountArgBytes(bulkPath(15)));
  const over = await verifyHead(opts({ sha: commitBulk(fit + 1, 15) }));
  assert.equal(over.outcome, "failed");
  assert.equal(over.stage, "export");
  assert.match(over.reason, /docker arguments/);
  assert.deepEqual(await calls(), [], "no docker call at all: nothing was paid for");
  await assert.rejects(verifyHead(opts({ sha: commitBulk(fit, 15) })), VerifyInfraError, "under the limit the export passes and docker is reached (the fake one fails)");
  assert.notDeepEqual(await calls(), []);
});
