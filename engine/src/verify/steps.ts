import { RUNNER_UID, execInContainer, killContainerProcesses, proxyEnv, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Mount } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { ExportRejectedError } from "./errors.ts";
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
  /** Directories of the checkout volume that stay writable in the verify container. */
  writable: readonly string[];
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
export async function createVolumes(ctx: RunCtx, writablePaths: readonly string[]): Promise<{ volumes: Volumes; keeper: ContainerHandle }> {
  const checkout = await makeVolume(ctx, "checkout");
  const evidence = await makeVolume(ctx, "evidence", ["type=tmpfs", "device=tmpfs", `o=size=${EVIDENCE_SIZE_MB}m,uid=${RUNNER_UID},gid=${RUNNER_UID},mode=0700`]);
  const keeper = await makeContainer(ctx, "keeper", {
    network: "none", user: USER, command: ["sleep", "infinity"],
    mounts: [{ type: "volume", source: evidence, target: EVIDENCE_DIR, readonly: true }],
  });
  await startContainer(keeper);
  return { volumes: { checkout, evidence, writable: writablePaths }, keeper };
}

/**
 * Extraction of hostile input happens here, inside a container that has nothing mounted but the checkout
 * volume, no network, a read-only root and no capabilities. The tar was already checked on the host
 * (checkTar); GNU tar adds its own refusals (absolute names, `..`) and `--no-same-owner`.
 */
export async function extractTree(ctx: RunCtx, vols: Volumes, tar: Buffer): Promise<void> {
  const box = await makeContainer(ctx, "extract", {
    network: "none", user: USER, workdir: "/checkout", command: ["sleep", "infinity"],
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout" }], tmpfs: [{ target: "/tmp", sizeMb: 64, uid: RUNNER_UID }],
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

/** Spec 7.4 step (1): `setup_install` with the egress allowlist (the slot network and its proxy) and a writable checkout. */
export async function runInstall(ctx: RunCtx, vols: Volumes, argv: readonly string[], timeoutMs: number): Promise<MainResult> {
  const c = await makeContainer(ctx, "install", {
    network: ctx.slot.network, user: USER, workdir: "/checkout", env: { ...BASE_ENV, ...proxyEnv() }, tmpfs: TMPFS,
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout" }], command: execArgv(argv),
  });
  const r = await runMain(ctx, c, timeoutMs);
  await removeContainer(ctx, c); // step (2): kill every process the install left
  return r;
}

/**
 * Spec 7.4 step (4): empty `writable_paths` and make each a real directory (a mount point). Returns a reason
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
}

/**
 * Spec 7.4 step (5): the checkout read-only except `writable_paths` (each mounted read-write from the same volume by subpath, so the owner stays the runner user), the evidence
 * volume, no network by default. The result is the exit code of the top-level process, nothing else.
 */
export async function runVerify(ctx: RunCtx, vols: Volumes, run: VerifyRun): Promise<MainResult> {
  const mounts: Mount[] = [
    { type: "volume", source: vols.checkout, target: "/checkout", readonly: true },
    ...vols.writable.map((p): Mount => ({ type: "volume", source: vols.checkout, target: `/checkout/${p}`, subpath: p })),
    { type: "volume", source: vols.evidence, target: EVIDENCE_DIR },
  ];
  const c = await makeContainer(ctx, "verify", {
    network: run.network ? ctx.slot.network : "none", user: USER, workdir: "/checkout", tmpfs: TMPFS, mounts,
    env: { ...BASE_ENV, KILN_EVIDENCE_DIR: EVIDENCE_DIR, ...(run.network ? proxyEnv() : {}) }, command: execArgv(run.argv),
  });
  const r = await runMain(ctx, c, run.timeoutMs);
  await removeContainer(ctx, c); // every process is dead before the evidence is read
  return r;
}
