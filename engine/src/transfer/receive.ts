import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitError, assertRefName, assertSha, hasCommit, runGit, withLock } from "../git/index.ts";
import type { ProjectGit, RunGitOptions, RunGitResult } from "../git/index.ts";
import { DEFAULT_LIMITS, checkPack, parseBundleHeader } from "./bundle.ts";
import type { TransferLimits } from "./bundle.ts";
import { TransferError } from "./errors.ts";
import type { TransferErrorCode } from "./errors.ts";

export interface ReceiveOptions {
  /** The one ref the bundle must carry (the ref the engine asked the runner to bundle), e.g. `refs/heads/kiln/T-1`. */
  ref: string;
  /** The SHA the engine assigned to the workspace. The bundle's history must contain it (I8). */
  assignedSha: string;
  /**
   * Where the accepted tip appears in `engine.git`: `refs/heads/kiln/...` or `refs/kiln/...` (the second is not
   * published to the mirror, so issue 16 can fold the commits there first).
   */
  destRef: string;
  /** Compare-and-swap on `destRef`: a sha it must hold now, `null` for "must not exist", undefined for no check. */
  expectedOldSha?: string | null;
  limits?: Partial<TransferLimits>;
  /** Private directory for scratch repos (default: the OS temp dir). Created 0700 when missing. */
  tmpDir?: string;
}

export interface NewCommit {
  sha: string;
  parents: string[];
}

export interface ReceivedBundle {
  /** The tip, now at `destRef`. */
  newSha: string;
  assignedSha: string;
  destRef: string;
  /** Commits in the bundle that are not in the assigned history, oldest first. Empty when nothing was added. */
  commits: NewCommit[];
}

const SCRATCH_REF = "refs/heads/incoming";
export const QUARANTINE_PREFIX = "refs/kiln/quarantine/";
const DEST_PREFIXES = ["refs/heads/kiln/", "refs/kiln/"];
const NOT_QUARANTINE = (ref: string): boolean => !ref.startsWith(QUARANTINE_PREFIX);

/** Run git on the host. A git failure becomes `onFail` (content problem); anything else is infrastructure. */
async function hostGit(args: string[], opts: RunGitOptions, onFail?: TransferErrorCode): Promise<RunGitResult> {
  try {
    return await runGit(args, opts);
  } catch (e) {
    if (!(e instanceof GitError) || e.code === "INVALID_ARGUMENT") throw e;
    if (e.code === "GIT_FAILED" && onFail !== undefined) throw new TransferError(onFail, `${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? "git"}: ${e.stderr.slice(0, 300)}`);
    throw new TransferError("ENGINE_GIT_FAILED", `${e.code}: ${e.message.slice(0, 300)}`);
  }
}

async function isAncestor(gitDir: string, ancestor: string, tip: string, timeoutMs: number): Promise<boolean> {
  const r = await hostGit(["merge-base", "--is-ancestor", ancestor, tip], { gitDir, okExitCodes: [1], timeoutMs });
  return r.exitCode === 0;
}

async function readBundle(path: string, limits: TransferLimits): Promise<Buffer> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new TransferError("TEMP_FILE_FAILED", "bundle file cannot be read");
  }
  if (!info.isFile()) throw new TransferError("TEMP_FILE_FAILED", "bundle path is not a regular file");
  if (info.size > limits.maxBundleBytes) throw new TransferError("BUNDLE_TOO_LARGE", `bundle is ${info.size} bytes (limit ${limits.maxBundleBytes})`);
  try {
    return await readFile(path);
  } catch {
    throw new TransferError("TEMP_FILE_FAILED", "bundle file cannot be read");
  }
}

function checkDest(destRef: string): void {
  assertRefName(destRef, "destRef");
  if (!DEST_PREFIXES.some((p) => destRef.startsWith(p)) || !NOT_QUARANTINE(destRef)) {
    throw new GitError("INVALID_ARGUMENT", "invalid destRef: must be under refs/heads/kiln/ or refs/kiln/");
  }
}

/**
 * Check a bundle file from the runner and, only if every check passes, make its tip visible at `destRef`
 * in `engine.git`.
 *
 * Nothing about the file is trusted. The checks run in a private scratch repo whose only link to the engine
 * is `objects/info/alternates` (read-only use of engine.git's objects), so a rejected bundle never writes to
 * `engine.git`: not a ref, not an object. Order: size; header (exactly one ref, the expected name); every
 * prerequisite exists in engine.git; pack walk with declared-size sums (expansion bombs), then
 * `index-pack --strict` (fsck of every object and its links); the tip is a commit that descends from
 * `assignedSha` (I8). Then, under the project lock, the tip is fetched into a quarantine ref, checked again
 * in engine.git, and moved to `destRef` in one ref transaction.
 */
export async function receiveBundle(project: ProjectGit, bundlePath: string, opts: ReceiveOptions): Promise<ReceivedBundle> {
  const limits: TransferLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  assertRefName(opts.ref, "ref");
  if (!opts.ref.startsWith("refs/heads/")) throw new GitError("INVALID_ARGUMENT", "invalid ref: expected refs/heads/...");
  assertSha(opts.assignedSha, "assignedSha");
  checkDest(opts.destRef);
  if (typeof opts.expectedOldSha === "string") assertSha(opts.expectedOldSha, "expectedOldSha");

  const buf = await readBundle(bundlePath, limits);
  const header = parseBundleHeader(buf);
  const only = header.refs[0];
  if (header.refs.length !== 1 || only === undefined || only.ref !== opts.ref) {
    const names = header.refs.slice(0, 5).map((r) => r.ref.slice(0, 60)).join(", ");
    throw new TransferError("BUNDLE_REFS", `bundle must carry exactly ${opts.ref}; it lists ${header.refs.length} ref(s): ${names}`);
  }
  const tip = only.sha;
  if (!(await hasCommit(project.engineGit, opts.assignedSha))) {
    throw new TransferError("ASSIGNED_SHA_MISSING", "the assigned commit is not in engine.git");
  }
  for (const p of header.prerequisites) {
    if (!(await hasCommit(project.engineGit, p))) throw new TransferError("BUNDLE_PREREQUISITES", `bundle needs commit ${p}, which engine.git does not have`);
  }
  checkPack(buf, header.packOffset, limits);

  const base = opts.tmpDir ?? tmpdir();
  await mkdir(base, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(base, "kiln-recv-"));
  try {
    const commits = await checkInScratch(project, scratch, buf, header.packOffset, tip, opts.assignedSha, limits);
    await publishTip(project, scratch, tip, opts, limits);
    return { newSha: tip, assignedSha: opts.assignedSha, destRef: opts.destRef, commits };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function checkInScratch(
  project: ProjectGit, scratch: string, buf: Buffer, packOffset: number, tip: string, assigned: string, limits: TransferLimits,
): Promise<NewCommit[]> {
  const timeoutMs = limits.timeoutMs;
  await hostGit(["init", "--bare", "--quiet", "--template=", scratch], { cwd: scratch, timeoutMs });
  try {
    await writeFile(join(scratch, "objects", "info", "alternates"), `${join(project.engineGit, "objects")}\n`, { flag: "wx" });
  } catch {
    throw new TransferError("TEMP_FILE_FAILED", "cannot write scratch repo");
  }
  const input = buf.subarray(packOffset);
  await hostGit(
    ["index-pack", "--stdin", "--fix-thin", "--strict", `--max-input-size=${limits.maxBundleBytes}`],
    { gitDir: scratch, input, timeoutMs, maxOutputBytes: 64 * 1024 }, "BUNDLE_OBJECTS_INVALID",
  );
  const kind = await hostGit(["cat-file", "-t", tip], { gitDir: scratch, timeoutMs, okExitCodes: [128] });
  if (kind.exitCode !== 0 || kind.stdout.toString().trim() !== "commit") {
    throw new TransferError("BUNDLE_OBJECTS_INVALID", "the bundle's ref does not point at a commit it contains");
  }
  await hostGit(["update-ref", SCRATCH_REF, tip], { gitDir: scratch, timeoutMs });
  if (!(await isAncestor(scratch, assigned, tip, timeoutMs))) {
    throw new TransferError("BUNDLE_NOT_DESCENDANT", "bundle history does not descend from the assigned commit");
  }
  const list = await hostGit(
    ["rev-list", "--reverse", "--topo-order", "--parents", `--max-count=${limits.maxCommits + 1}`, tip, `^${assigned}`],
    { gitDir: scratch, timeoutMs },
  );
  const commits = list.stdout.toString("utf8").split("\n").filter(Boolean).map((line) => {
    const [sha, ...parents] = line.split(" ");
    return { sha: sha!, parents };
  });
  if (commits.length > limits.maxCommits) throw new TransferError("BUNDLE_TOO_MANY_COMMITS", `bundle adds more than ${limits.maxCommits} commits`);
  return commits;
}

async function publishTip(project: ProjectGit, scratch: string, tip: string, opts: ReceiveOptions, limits: TransferLimits): Promise<void> {
  const timeoutMs = limits.timeoutMs;
  const q = `${QUARANTINE_PREFIX}${randomBytes(8).toString("hex")}`;
  await withLock(project.lockPath, async () => {
    let done = false;
    try {
      await hostGit(
        ["-c", "fetch.fsckObjects=true", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--", scratch, `+${SCRATCH_REF}:${q}`],
        { gitDir: project.engineGit, timeoutMs }, "BUNDLE_OBJECTS_INVALID",
      );
      const got = (await hostGit(["rev-parse", "--verify", `${q}^{commit}`], { gitDir: project.engineGit, timeoutMs })).stdout.toString().trim();
      if (got !== tip || !(await isAncestor(project.engineGit, opts.assignedSha, q, timeoutMs))) {
        throw new TransferError("BUNDLE_NOT_DESCENDANT", "engine.git does not agree with the scratch check");
      }
      const old = opts.expectedOldSha === undefined ? "" : ` ${opts.expectedOldSha ?? "0".repeat(40)}`;
      const tx = `start\nupdate ${opts.destRef} ${tip}${old}\ndelete ${q} ${tip}\nprepare\ncommit\n`;
      try {
        await runGit(["update-ref", "--stdin"], { gitDir: project.engineGit, input: tx, timeoutMs });
      } catch (e) {
        if (e instanceof GitError && e.code === "GIT_FAILED") throw new TransferError("DEST_REF_MOVED", `${opts.destRef} is not at the expected value`);
        throw e;
      }
      done = true;
    } finally {
      // Best effort: a leftover quarantine ref is invisible to publish() and removed by sweepQuarantine().
      if (!done) await runGit(["update-ref", "-d", q], { gitDir: project.engineGit, timeoutMs, okExitCodes: [1] }).catch(() => undefined);
    }
  });
}

/** Delete quarantine refs left by an engine crash between fetch and publish. Call under no other lock use. */
export async function sweepQuarantine(project: ProjectGit): Promise<number> {
  return await withLock(project.lockPath, async () => {
    const out = await runGit(["for-each-ref", "--format=%(refname)", QUARANTINE_PREFIX], { gitDir: project.engineGit });
    const refs = out.stdout.toString("utf8").split("\n").filter(Boolean);
    for (const r of refs) await runGit(["update-ref", "-d", r], { gitDir: project.engineGit });
    return refs.length;
  });
}
