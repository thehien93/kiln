import { DB_ALIAS, RUNNER_UID, execInContainer, killContainerProcesses, proxyEnv, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Mount } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { ExportRejectedError, VerifyInputError } from "./errors.ts";
import { tarFailureIsContent } from "./tar-check.ts";
import { makeContainer, makeVolume, removeContainer, runMain } from "./docker-run.ts";
import type { MainResult, RunCtx } from "./docker-run.ts";

/** One step of spec 7.4 each, so a later issue can add the grader tree, the guardrail mounts and the DB between them. */

const USER = `${RUNNER_UID}:${RUNNER_UID}`;
const EVIDENCE_DIR = "/evidence";
const EVIDENCE_SIZE_MB = 16;
const BASE_ENV = {
  HOME: "/home/kiln", TMPDIR: "/tmp", XDG_CACHE_HOME: "/home/kiln/.cache", npm_config_cache: "/home/kiln/.npm", CI: "true",
};
const TMPFS = [{ target: "/home/kiln", sizeMb: 256, uid: RUNNER_UID }, { target: "/tmp", sizeMb: 512, uid: RUNNER_UID }];

/** `sh -c 'exec "$0" "$@"'`: a missing or non-executable command is exit 126 or 127 of a container that did start. */
const execArgv = (argv: readonly string[]): string[] => ["sh", "-c", 'exec "$0" "$@"', ...argv];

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
export async function extractTree(ctx: RunCtx, volume: string, tar: Buffer, role = "extract"): Promise<void> {
  const box = await makeContainer(ctx, role, {
    network: "none", user: USER, workdir: "/checkout", command: ["sleep", "infinity"],
    mounts: [{ type: "volume", source: volume, target: "/checkout" }], tmpfs: [{ target: "/tmp", sizeMb: 64, uid: RUNNER_UID }],
  });
  await startContainer(box);
  const r = await execInContainer(box, { args: ["tar", "-x", "-f", "-", "-C", "/checkout", "--no-same-owner", "--no-same-permissions"], stdin: tar, timeoutMs: 10 * 60_000, maxOutputBytes: 64 * 1024 });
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

/** Names of an npm package: the allowlist is a list of these and nothing else (it becomes arguments of `<pm> rebuild`). */
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
export const PACKAGE_MANAGERS: readonly string[] = ["pnpm", "npm"];

export function rebuildArgv(manager: string, packages: readonly string[]): string[] {
  if (!PACKAGE_MANAGERS.includes(manager)) throw new VerifyInputError(`rebuild manager must be one of ${PACKAGE_MANAGERS.join(", ")}`);
  for (const p of packages) if (!PACKAGE_NAME.test(p) || p.length > 214) throw new VerifyInputError(`rebuild allowlist entry is not a package name: ${JSON.stringify(p.slice(0, 60))}`);
  return [manager, "rebuild", ...packages];
}

/**
 * Spec 7.4 step (1), second part: build only the allowlisted packages (their install scripts run here, with the
 * egress allowlist and no secret). The pnpmfile stays off. The allowlist comes from the project config at base.
 */
export async function runRebuild(ctx: RunCtx, vols: Volumes, argv: readonly string[], timeoutMs: number): Promise<MainResult> {
  // pnpm 10 builds a dependency only if the head's own `onlyBuiltDependencies` says so, a field the head controls. The
  // allowlist is the argument list of `pnpm rebuild <names>` (it builds exactly those and no other), so pnpm is told to allow any build.
  return await runInstallLike(ctx, vols, "rebuild", argv, timeoutMs, { npm_config_ignore_pnpmfile: "true", npm_config_dangerously_allow_all_builds: "true" });
}

async function runInstallLike(ctx: RunCtx, vols: Volumes, role: string, argv: readonly string[], timeoutMs: number, extra: Record<string, string>): Promise<MainResult> {
  const c = await makeContainer(ctx, role, {
    network: ctx.slot.network, user: USER, workdir: "/checkout", env: { ...BASE_ENV, ...proxyEnv(), ...extra }, tmpfs: TMPFS,
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout" }, ...guardMounts(vols)], command: execArgv(argv),
  });
  const r = await runMain(ctx, c, timeoutMs);
  await removeContainer(ctx, c); // step (2): kill every process the install left
  return r;
}

/**
 * Spec 7.4 step (4), which runs after the integrity check of step (3): empty `writable_paths` and make each a real directory (a mount point). Returns a reason
 * when the install left something that cannot be emptied (a fail of the head); undefined when done. Any
 * other failure of the helper is an infrastructure error (thrown).
 */
export async function prepareWritable(ctx: RunCtx, vols: Volumes): Promise<string | undefined> {
  if (vols.writable.length === 0) return undefined;
  const c = await makeContainer(ctx, "prepare", {
    network: "none", user: USER, workdir: "/checkout",
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout" }],
    command: ["node", "/opt/kiln/kiln-prepare.mjs", "/checkout", ...vols.writable],
  });
  const r = await runMain(ctx, c, 120_000);
  await removeContainer(ctx, c);
  if (!r.timedOut && r.exitCode === 3) return `the install left a tree in writable_paths that cannot be emptied: ${r.logTail.trim().slice(-300)}`;
  if (!r.timedOut && r.exitCode === 4) throw new Error(`preparing writable paths hit a host I/O error (infrastructure, not the head): ${r.logTail.trim().slice(-300)}`);
  if (r.timedOut || r.exitCode !== 0) throw new Error(`preparing writable paths failed (exit ${r.exitCode}): ${r.logTail.slice(-300)}`);
  return undefined;
}

/** The keeper holds the evidence tmpfs. If it is gone, so is the evidence: infrastructure, not a verdict. */
export async function assertKeeperRunning(ctx: RunCtx, keeper: ContainerHandle): Promise<void> {
  const state = await docker(["inspect", "--format", "{{.State.Running}}", keeper.id ?? keeper.name], { bin: ctx.bin });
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

/**
 * Spec 7.4 step (5): the checkout read-only except `writable_paths` (each mounted read-write from the same volume by subpath, so the owner stays the runner user), the evidence
 * volume, no network by default. The result is the exit code of the top-level process, nothing else.
 */
export async function runVerify(ctx: RunCtx, vols: Volumes, run: VerifyRun): Promise<MainResult> {
  const mounts: Mount[] = [
    { type: "volume", source: vols.checkout, target: "/checkout", readonly: true },
    ...vols.writable.map((p): Mount => ({ type: "volume", source: vols.checkout, target: `/checkout/${p}`, subpath: p })),
    ...guardMounts(vols),
    { type: "volume", source: vols.evidence, target: EVIDENCE_DIR },
  ];
  const c = await makeContainer(ctx, "verify", {
    network: run.network || run.databaseUrl !== undefined ? ctx.slot.network : "none", user: USER, workdir: "/checkout", tmpfs: TMPFS, mounts,
    env: { ...BASE_ENV, KILN_EVIDENCE_DIR: EVIDENCE_DIR, ...(run.network ? proxyEnv([DB_ALIAS]) : {}), ...(run.databaseUrl === undefined ? {} : { DATABASE_URL: run.databaseUrl }) }, command: execArgv(run.argv),
  });
  const r = await runMain(ctx, c, run.timeoutMs);
  await removeContainer(ctx, c); // every process is dead before the evidence is read
  return r;
}
