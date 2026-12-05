import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitError, assertRefName, assertSha, hasCommit, runGit, withLock } from "../git/index.ts";
import type { ProjectGit, RunGitOptions, RunGitResult } from "../git/index.ts";
import { DEFAULT_LIMITS, checkPack, parseBundleHeader } from "./bundle.ts";
import type { TransferLimits } from "./bundle.ts";
import { TransferError } from "./errors.ts";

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
  /**
   * Compare-and-swap on `destRef`: the sha it must hold now, or `null` for "must not exist". Required, so a
   * caller cannot forget it; a ref that moved in between fails with DEST_REF_MOVED and nothing changes.
   */
  expectedOldSha: string | null;
  limits?: Partial<TransferLimits>;
  /**
   * Private directory (the engine gives one under `$KILN_HOME`) for scratch repos and bundle files. Created
   * 0700 when missing. A crash can leave hostile data in it: `sweepQuarantine` removes the leftovers.
   */
  tmpDir: string;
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

/** Programming mistakes stay as they are; every other failure of the git layer (lock timeout, spawn, disk) is infrastructure. */
async function infra<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof GitError && e.code !== "INVALID_ARGUMENT") throw new TransferError("ENGINE_GIT_FAILED", `${e.code}: ${e.message.slice(0, 300)}`);
    throw e;
  }
}

/**
 * Run git on the host. With `hostile` set the input is the bundle's content, so a failure, a timeout or an
 * output limit is the content's fault: policy (`hostile` for a failure, BUNDLE_PROCESSING_LIMIT for the limits).
 */
async function hostGit(args: string[], opts: RunGitOptions, hostile?: "BUNDLE_OBJECTS_INVALID"): Promise<RunGitResult> {
  try {
    return await runGit(args, opts);
  } catch (e) {
    if (hostile !== undefined && e instanceof GitError) {
      const what = args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? "git";
      if (e.code === "TIMEOUT" || e.code === "OUTPUT_LIMIT") throw new TransferError("BUNDLE_PROCESSING_LIMIT", `${what}: ${e.message.slice(0, 200)}`);
      if (e.code === "GIT_FAILED" || e.code === "GIT_SIGNALED") throw new TransferError(hostile, `${what}: ${e.stderr.slice(0, 300)}`);
    }
    throw e;
  }
}

async function isAncestor(gitDir: string, ancestor: string, tip: string, timeoutMs: number, hostile?: "BUNDLE_OBJECTS_INVALID"): Promise<boolean> {
  const r = await hostGit(["merge-base", "--is-ancestor", ancestor, tip], { gitDir, okExitCodes: [1], timeoutMs }, hostile);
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
  if (!DEST_PREFIXES.some((p) => destRef.startsWith(p)) || destRef.startsWith(QUARANTINE_PREFIX)) {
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
 * `index-pack --strict` (fsck of every object and its links); then the provenance check: the tip, every
 * commit new against the assigned SHA and every tree and blob they add must be objects of the bundle's own
 * pack (not just objects engine.git already holds, e.g. another task's commit), and a new commit's parents
 * are the assigned SHA or other new commits; last, the tip descends from `assignedSha` (I8). Then, under the
 * project lock, the tip is fetched into a quarantine ref, checked again in engine.git, and moved to `destRef`
 * in one ref transaction with a compare-and-swap.
 */
export async function receiveBundle(project: ProjectGit, bundlePath: string, opts: ReceiveOptions): Promise<ReceivedBundle> {
  const limits: TransferLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  assertRefName(opts.ref, "ref");
  if (!opts.ref.startsWith("refs/heads/")) throw new GitError("INVALID_ARGUMENT", "invalid ref: expected refs/heads/...");
  assertSha(opts.assignedSha, "assignedSha");
  checkDest(opts.destRef);
  if (opts.expectedOldSha !== null) assertSha(opts.expectedOldSha, "expectedOldSha");
  return await infra(() => receive(project, bundlePath, opts, limits));
}

async function receive(project: ProjectGit, bundlePath: string, opts: ReceiveOptions, limits: TransferLimits): Promise<ReceivedBundle> {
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

  await mkdir(opts.tmpDir, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(opts.tmpDir, "kiln-recv-"));
  try {
    const commits = await checkInScratch(project, scratch, buf, header.packOffset, tip, opts.assignedSha, limits);
    await publishTip(project, scratch, tip, opts, limits);
    return { newSha: tip, assignedSha: opts.assignedSha, destRef: opts.destRef, commits };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Object ids that the pack itself carries (not the bases index-pack appended to complete a thin pack). */
async function packObjects(scratch: string, packHash: string, originalEnd: number, timeoutMs: number): Promise<Set<string>> {
  const idx = await readFile(join(scratch, "objects", "pack", `pack-${packHash}.idx`));
  const shown = await hostGit(["show-index"], { gitDir: scratch, input: idx, timeoutMs, maxOutputBytes: 64 * 1024 * 1024 }, "BUNDLE_OBJECTS_INVALID");
  const own = new Set<string>();
  for (const line of shown.stdout.toString("utf8").split("\n")) {
    const m = /^(\d+) ([0-9a-f]{40})/.exec(line);
    // --fix-thin writes the missing delta bases after the last original object, so their offset is >= originalEnd.
    if (m && Number(m[1]) < originalEnd) own.add(m[2]!);
  }
  return own;
}

async function checkInScratch(
  project: ProjectGit, scratch: string, buf: Buffer, packOffset: number, tip: string, assigned: string, limits: TransferLimits,
): Promise<NewCommit[]> {
  const timeoutMs = limits.timeoutMs;
  const H = "BUNDLE_OBJECTS_INVALID" as const;
  await hostGit(["init", "--bare", "--quiet", "--template=", scratch], { cwd: scratch, timeoutMs: DEFAULT_LIMITS.timeoutMs });
  try {
    await writeFile(join(scratch, "objects", "info", "alternates"), `${join(project.engineGit, "objects")}\n`, { flag: "wx" });
  } catch {
    throw new TransferError("TEMP_FILE_FAILED", "cannot write scratch repo");
  }
  const indexed = await hostGit(
    ["index-pack", "--stdin", "--fix-thin", "--strict", `--max-input-size=${limits.maxBundleBytes}`],
    { gitDir: scratch, input: buf.subarray(packOffset), timeoutMs, maxOutputBytes: 64 * 1024 }, H,
  );
  const packHash = /^pack\t([0-9a-f]{40})/m.exec(indexed.stdout.toString("utf8"))?.[1];
  if (packHash === undefined) throw new TransferError(H, "index-pack did not report a pack");
  const own = await packObjects(scratch, packHash, buf.length - 20 - packOffset, timeoutMs);

  const kind = await hostGit(["cat-file", "-t", tip], { gitDir: scratch, timeoutMs, okExitCodes: [128] }, H);
  if (kind.exitCode !== 0 || kind.stdout.toString().trim() !== "commit") {
    throw new TransferError(H, "the bundle's ref does not point at a commit it contains");
  }
  await hostGit(["update-ref", SCRATCH_REF, tip], { gitDir: scratch, timeoutMs });
  if (!(await isAncestor(scratch, assigned, tip, timeoutMs, H))) {
    throw new TransferError("BUNDLE_NOT_DESCENDANT", "bundle history does not descend from the assigned commit");
  }
  const list = await hostGit(
    ["rev-list", "--reverse", "--topo-order", "--parents", `--max-count=${limits.maxCommits + 1}`, tip, `^${assigned}`],
    { gitDir: scratch, timeoutMs }, H,
  );
  const commits = list.stdout.toString("utf8").split("\n").filter(Boolean).map((line) => {
    const [sha, ...parents] = line.split(" ");
    return { sha: sha!, parents };
  });
  if (commits.length > limits.maxCommits) throw new TransferError("BUNDLE_TOO_MANY_COMMITS", `bundle adds more than ${limits.maxCommits} commits`);
  await checkProvenance(scratch, commits, own, tip, assigned, limits);
  return commits;
}

/**
 * The scratch repo also sees all of engine.git through its alternates, so "the commit exists" proves nothing:
 * a bundle with an empty pack could name another task's commit as its tip. Everything the bundle adds against
 * the assigned SHA has to be in the bundle's own pack.
 */
async function checkProvenance(scratch: string, commits: NewCommit[], own: Set<string>, tip: string, assigned: string, limits: TransferLimits): Promise<void> {
  const fail = (why: string): TransferError => new TransferError("BUNDLE_OBJECTS_INVALID", why);
  const newCommits = new Set(commits.map((c) => c.sha));
  if (tip !== assigned && !newCommits.has(tip)) throw fail("the bundle's tip is not a new commit");
  for (const c of commits) {
    if (!own.has(c.sha)) throw fail(`commit ${c.sha} is not in the bundle's pack`);
    for (const p of c.parents) {
      if (p !== assigned && !newCommits.has(p)) throw fail(`commit ${c.sha} has a parent outside the bundle and the assigned commit`);
    }
  }
  const objs = await hostGit(["rev-list", "--objects", "--no-object-names", tip, `^${assigned}`], {
    gitDir: scratch, timeoutMs: limits.timeoutMs, maxOutputBytes: 64 * 1024 * 1024,
  }, "BUNDLE_OBJECTS_INVALID");
  for (const sha of objs.stdout.toString("utf8").split("\n")) {
    if (sha !== "" && !own.has(sha)) throw fail(`object ${sha} reachable from the tip is not in the bundle's pack`);
  }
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
      const got = (await runGit(["rev-parse", "--verify", `${q}^{commit}`], { gitDir: project.engineGit, timeoutMs })).stdout.toString().trim();
      if (got !== tip || !(await isAncestor(project.engineGit, opts.assignedSha, q, timeoutMs))) {
        throw new TransferError("BUNDLE_NOT_DESCENDANT", "engine.git does not agree with the scratch check");
      }
      const tx = `start\nupdate ${opts.destRef} ${tip} ${opts.expectedOldSha ?? "0".repeat(40)}\ndelete ${q} ${tip}\nprepare\ncommit\n`;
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
  }, { timeoutMs: limits.lockTimeoutMs });
}

export interface SweepOptions {
  /** The private directory given to exportBundle and receiveBundle. */
  tmpDir: string;
  /** Only remove leftovers older than this (default 0: everything). Use 0 only when no transfer is running, e.g. at engine start. */
  olderThanMs?: number;
}

export interface SweepResult {
  refs: number;
  dirs: number;
  packs: number;
}

const TMP_DIR = /^kiln-(recv|bundle)-/;
// Files git leaves in objects/pack when a fetch or index-pack dies half way.
const TMP_PACK = /^(tmp_pack_|\.tmp-)/;

/**
 * Clean up after a crash, under the project lock: quarantine refs, `kiln-recv-*` and `kiln-bundle-*`
 * directories (which can hold up to a bundle's worth of hostile data) in `tmpDir`, and temporary pack files
 * in engine.git.
 */
export async function sweepQuarantine(project: ProjectGit, opts: SweepOptions): Promise<SweepResult> {
  return await infra(() => withLock(project.lockPath, async () => {
    const out = await runGit(["for-each-ref", "--format=%(refname)", QUARANTINE_PREFIX], { gitDir: project.engineGit });
    const refs = out.stdout.toString("utf8").split("\n").filter(Boolean);
    for (const r of refs) await runGit(["update-ref", "-d", r], { gitDir: project.engineGit });
    const older = opts.olderThanMs ?? 0;
    const cutoff = older > 0 ? Date.now() - older : Infinity;
    const dirs = await removeOld(opts.tmpDir, TMP_DIR, cutoff);
    const packs = await removeOld(join(project.engineGit, "objects", "pack"), TMP_PACK, cutoff);
    return { refs: refs.length, dirs, packs };
  }));
}

async function removeOld(dir: string, name: RegExp, cutoff: number): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  let n = 0;
  for (const entry of names) {
    if (!name.test(entry)) continue;
    const p = join(dir, entry);
    const info = await lstat(p);
    if (info.mtimeMs > cutoff) continue;
    await rm(p, { recursive: true, force: true });
    n++;
  }
  return n;
}
