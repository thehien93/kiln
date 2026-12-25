import { DB_ALIAS, RUNNER_UID, execInContainer, killContainerProcesses, proxyEnv, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Mount } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { PACKAGE_MANAGERS, rebuildProblem } from "../contract/rebuild.ts";
import { ExportRejectedError, VerifyInputError } from "./errors.ts";
import { tarFailureIsContent } from "./tar-check.ts";
import { DOCKER_CALL_MS, KERNEL_KILL_ATTEMPTS, killedByKernel, makeContainer, makeVolume, removeContainer, runMain } from "./docker-run.ts";
import type { MainResult, RunCtx } from "./docker-run.ts";

/** One step of spec 7.4 each, so a later issue can add the grader tree, the guardrail mounts and the DB between them. */

export const USER = `${RUNNER_UID}:${RUNNER_UID}`;
const EVIDENCE_DIR = "/evidence";
const EVIDENCE_SIZE_MB = 16;
export const BASE_ENV = {
  HOME: "/home/kiln", TMPDIR: "/tmp", XDG_CACHE_HOME: "/home/kiln/.cache", npm_config_cache: "/home/kiln/.npm", CI: "true",
};
export const TMPFS = [{ target: "/home/kiln", sizeMb: 256, uid: RUNNER_UID }, { target: "/tmp", sizeMb: 512, uid: RUNNER_UID }];

/** `sh -c 'exec "$0" "$@"'`: a missing or non-executable command is exit 126 or 127 of a container that did start. */
export const execArgv = (argv: readonly string[]): string[] => ["sh", "-c", 'exec "$0" "$@"', ...argv];

export interface Volumes {
  checkout: string;
  evidence: string;
  /** The guardrail files and manifests of the graded version (`/grader`, spec 7.4). Only the helpers and the per-file mounts read it. */
  grader: string;
  /** Directories of the checkout volume that stay writable in the verify container. */
  writable: readonly string[];
  /** Repo-relative guardrail files, each bind-mounted read-only from `grader` over its place in the checkout. */
  guarded: readonly string[];
}

/** One read-only mount per guardrail file, from the grader volume. The bytes are the engine's, whatever the checkout holds. */
export function guardMounts(vols: Volumes): Mount[] {
  return vols.guarded.map((p): Mount => ({ type: "volume", source: vols.grader, target: `/checkout/${p}`, subpath: p, readonly: true }));
}

/** Spec 7.4: before the grading container, stop every process of the runner (the runner is left stopped). */
export async function quiesceRunner(ctx: RunCtx): Promise<void> {
  await killContainerProcesses(ctx.slot.runner, { restart: false });
}

/**
 * The checkout volume, and the evidence volume. The evidence volume is a size-limited tmpfs: a test that
 * fills it gets ENOSPC at 16 MiB and cannot fill the host's disk. A tmpfs volume lives only while a
 * container uses it, so `keeper` holds it until the evidence has been read.
 */
export async function createVolumes(ctx: RunCtx, writablePaths: readonly string[], guarded: readonly string[]): Promise<{ volumes: Volumes; keeper: ContainerHandle }> {
  const checkout = await makeVolume(ctx, "checkout");
  const grader = await makeVolume(ctx, "grader");
  const evidence = await makeVolume(ctx, "evidence", ["type=tmpfs", "device=tmpfs", `o=size=${EVIDENCE_SIZE_MB}m,uid=${RUNNER_UID},gid=${RUNNER_UID},mode=0700`]);
  const keeper = await makeContainer(ctx, "keeper", {
    network: "none", user: USER, command: ["sleep", "infinity"],
    mounts: [{ type: "volume", source: evidence, target: EVIDENCE_DIR, readonly: true }],
  });
  await startContainer(keeper);
  return { volumes: { checkout, evidence, grader, writable: writablePaths, guarded }, keeper };
}

/**
 * Extraction of hostile input happens here, inside a container that has nothing mounted but the checkout
 * volume, no network, a read-only root and no capabilities. The tar was already checked on the host
 * (checkTar); GNU tar adds its own refusals (absolute names, `..`) and `--no-same-owner`.
 */
/** The time limit of one extraction of a tree into its volume. */
export const EXTRACT_MS = 10 * 60_000;

export async function extractTree(ctx: RunCtx, volume: string, tar: Buffer, role = "extract"): Promise<void> {
  const box = await makeContainer(ctx, role, {
    network: "none", user: USER, workdir: "/checkout", command: ["sleep", "infinity"],
    mounts: [{ type: "volume", source: volume, target: "/checkout" }], tmpfs: [{ target: "/tmp", sizeMb: 64, uid: RUNNER_UID }],
  });
  await startContainer(box);
  const r = await execInContainer(box, { args: ["tar", "-x", "-f", "-", "-C", "/checkout", "--no-same-owner", "--no-same-permissions"], stdin: tar, timeoutMs: EXTRACT_MS, maxOutputBytes: 64 * 1024 });
  await removeContainer(ctx, box);
  if (r.timedOut || r.exitCode !== 0) {
    const text = r.stderr.toString().slice(0, 500);
    if (!r.timedOut && tarFailureIsContent(r.exitCode, text)) throw new ExportRejectedError(`tar could not extract the tree: ${text}`);
    throw new Error(`tar extraction failed (exit ${r.exitCode}${r.timedOut ? ", timed out" : ""}): ${text}`);
  }
}

/**
 * Spec 7.4 step (1): `setup_install` with the egress allowlist (the slot network and its proxy) and a writable
 * checkout whose guardrail files are the read-only ones of `/grader`. The engine forces "no lifecycle scripts, no
 * pnpmfile" through the environment too, so a Makefile that forgets the flag still cannot run a dependency's
 * script or the head's `.pnpmfile.cjs`; the build of the allowlisted packages is the separate step runRebuild.
 */
export async function runInstall(ctx: RunCtx, vols: Volumes, argv: readonly string[], timeoutMs: number): Promise<MainResult> {
  return await runInstallLike(ctx, vols, "install", argv, timeoutMs, { npm_config_ignore_scripts: "true", npm_config_ignore_pnpmfile: "true" });
}

export { PACKAGE_MANAGERS };

/** The allowlist becomes arguments of `<pm> rebuild`, so it is checked with the same rule as the project loader (contract/rebuild.ts). */
export function rebuildArgv(manager: string, packages: readonly string[]): string[] {
  const problem = rebuildProblem(manager, packages);
  if (problem !== undefined) throw new VerifyInputError(problem);
  return [manager, "rebuild", ...packages];
}

/**
 * What the allowlist does and does not bind (L113). It is a list of NAMES: a task branch can change the version or the source of a listed
 * package, or install another package under a listed name, and the scripts of the package then found under that name run. Which forms do,
 * per manager, is probed against the real pnpm and npm in rebuild-forms.test.ts. The schema description and the template say the same
 * words (pinned by rebuild.test.ts).
 */
export const REBUILD_IS_BY_NAME =
  "The list names packages only: a task branch can change the version or the source of a listed package, or install another package under a listed name (npm refuses this), and the scripts of the package then found under that name run. " +
  "They run in a disposable container with no secret and only the egress allowlist, the same reach the agent that wrote the branch already had.";

/** npm selects by the name in node_modules, which an alias lets the head choose: the guard refuses that before npm starts (kiln-rebuild-guard.mjs). pnpm selects by the real name. */
export const rebuildCommand = (argv: readonly string[]): string[] => (argv[0] === "npm" ? ["node", "/opt/kiln/kiln-rebuild-guard.mjs", "/checkout", ...argv] : [...argv]);

/**
 * Spec 7.4 step (1), second part: build only the allowlisted packages (their install scripts run here, with the
 * egress allowlist and no secret). The pnpmfile stays off. The allowlist comes from the project config at base.
 */
export async function runRebuild(ctx: RunCtx, vols: Volumes, argv: readonly string[], timeoutMs: number): Promise<MainResult> {
  // pnpm 10 builds a dependency only if the head's own `onlyBuiltDependencies` says so, a field the head controls. The
  // allowlist is the argument list of `pnpm rebuild <names>` (it builds exactly those and no other), so pnpm is told to allow any build.
  return await runInstallLike(ctx, vols, "rebuild", rebuildCommand(argv), timeoutMs, { npm_config_ignore_pnpmfile: "true", npm_config_dangerously_allow_all_builds: "true" });
}

async function runInstallLike(ctx: RunCtx, vols: Volumes, role: string, argv: readonly string[], timeoutMs: number, extra: Record<string, string>): Promise<MainResult> {
  const c = await makeContainer(ctx, role, {
    network: ctx.slot.network, user: USER, workdir: "/checkout", env: { ...BASE_ENV, ...proxyEnv(), ...extra }, tmpfs: TMPFS,
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout" }, ...guardMounts(vols)], command: execArgv(argv),
  });
  const r = await runMain(ctx, c, timeoutMs);
  // Step (2). When the top-level process has ended the container has stopped and the kernel has ended its whole pid namespace, so
  // no process of the install is left whether or not the container is removed here (mutation D5/D12: equivalent, no test can tell). The
  // removal frees the name, the layers and the anonymous volumes now instead of at cleanupCtx.
  await removeContainer(ctx, c);
  return r;
}

/**
 * What a run of kiln-prepare.mjs means. The helper walks the head's tree, so what the tree can do to it is the head's
 * doing: a timeout, an out-of-memory kill (the walk is bounded, so only a tree of absurd shape reaches it) and exit 3
 * (a tree that cannot be emptied) are a fail of the head, never infrastructure, or an attacker would get free retries
 * (setup_infra_retries). Exit 4 (a host I/O error) and anything else (a crash, docker) are infrastructure: thrown.
 * Returns the reason of the fail, or undefined when the paths are ready.
 */
export function interpretPrepare(r: MainResult, what: string): string | undefined {
  const tail = r.logTail.trim().slice(-300);
  if (r.timedOut) return `${what} could not be emptied within the time limit: the tree is too large`;
  if (r.oomKilled) return `${what} could not be emptied within the memory limit: the tree is too large`;
  if (r.exitCode === 3) return `${what} holds a tree that cannot be emptied: ${tail}`;
  if (r.exitCode === 4) throw new Error(`preparing ${what} hit a host I/O error (infrastructure, not the head): ${tail}`);
  if (r.exitCode !== 0) throw new Error(`preparing ${what} failed (exit ${r.exitCode}): ${tail}`);
  return undefined;
}

/** Empty each path and make it a real directory, with the engine's own helper in a container that holds only the checkout. */
async function prepareDirs(ctx: RunCtx, vols: Volumes, paths: readonly string[], role: string, what: string): Promise<string | undefined> {
  if (paths.length === 0) return undefined;
  const c = await makeContainer(ctx, role, {
    network: "none", user: USER, workdir: "/checkout", ...(ctx.helperLimits ? { limits: ctx.helperLimits } : {}),
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout" }],
    command: ["node", "/opt/kiln/kiln-prepare.mjs", "/checkout", ...paths],
  });
  let r: MainResult;
  for (let attempt = 1; ; attempt++) {
    const startedSec = Math.floor(Date.now() / 1000);
    r = await runMain(ctx, c, 120_000);
    // Exit 137 that docker did not send (runMain throws for those) is a kernel kill for memory; the emptying is idempotent, so try again.
    if (r.oomKilled || attempt >= KERNEL_KILL_ATTEMPTS || !(await killedByKernel(ctx, c, r.exitCode, startedSec))) break;
  }
  await removeContainer(ctx, c);
  return interpretPrepare(r.exitCode === 137 && !r.oomKilled ? { ...r, oomKilled: true } : r, what);
}

/**
 * Spec 7.4 step (1), before the install: the engine empties every `dependency_path` itself (a symlink or file in the
 * way, a swapped parent, a nested path: all replaced by an empty directory), so what the integrity check later skips
 * is only what the install wrote. A project command never does this: it is the head's. The list has no path inside another (normalizeWritablePaths).
 */
export async function prepareDependencies(ctx: RunCtx, vols: Volumes, paths: readonly string[]): Promise<string | undefined> {
  return await prepareDirs(ctx, vols, paths, "prepare-deps", "a dependency path");
}

/** Spec 7.4 step (4), after the integrity check of step (3): empty `writable_paths` and make each a mount point. */
export async function prepareWritable(ctx: RunCtx, vols: Volumes): Promise<string | undefined> {
  return await prepareDirs(ctx, vols, vols.writable, "prepare", "a writable path");
}

/** The keeper holds the evidence tmpfs. If it is gone, so is the evidence: infrastructure, not a verdict. */
export async function assertKeeperRunning(ctx: RunCtx, keeper: ContainerHandle): Promise<void> {
  const state = await docker(["inspect", "--format", "{{.State.Running}}", keeper.id ?? keeper.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS });
  if (state !== "true") throw new Error("the evidence keeper container is not running: the evidence volume is lost");
}

export interface VerifyRun {
  argv: readonly string[];
  timeoutMs: number;
  /** Default false: no network at all. true joins the slot network with the egress proxy. */
  network: boolean;
  /** DATABASE_URL of the fresh run database: the container joins the slot network (the DB is on it), without proxy variables unless `network`. */
  databaseUrl?: string;
}

/** The checkout of a graded container: read-only except `writable_paths` (each mounted read-write from the same volume by subpath, so the owner stays the runner user), and each guardrail file read-only from `/grader`. */
export function gradedMounts(vols: Volumes): Mount[] {
  return [
    { type: "volume", source: vols.checkout, target: "/checkout", readonly: true },
    ...vols.writable.map((p): Mount => ({ type: "volume", source: vols.checkout, target: `/checkout/${p}`, subpath: p })),
    ...guardMounts(vols),
  ];
}

/**
 * Spec 7.4 step (5): the checkout read-only except `writable_paths` (each mounted read-write from the same volume by subpath, so the owner stays the runner user), the evidence
 * volume, no network by default. The result is the exit code of the top-level process, nothing else.
 */
export async function runVerify(ctx: RunCtx, vols: Volumes, run: VerifyRun): Promise<MainResult> {
  const mounts: Mount[] = [...gradedMounts(vols), { type: "volume", source: vols.evidence, target: EVIDENCE_DIR }];
  const c = await makeContainer(ctx, "verify", {
    network: run.network || run.databaseUrl !== undefined ? ctx.slot.network : "none", user: USER, workdir: "/checkout", tmpfs: TMPFS, mounts,
    env: { ...BASE_ENV, KILN_EVIDENCE_DIR: EVIDENCE_DIR, ...(run.network ? proxyEnv([DB_ALIAS]) : {}), ...(run.databaseUrl === undefined ? {} : { DATABASE_URL: run.databaseUrl }) }, command: execArgv(run.argv),
  });
  const r = await runMain(ctx, c, run.timeoutMs);
  await removeContainer(ctx, c); // see runInstallLike: the processes ended with the container; this frees its resources before the evidence is read
  return r;
}
