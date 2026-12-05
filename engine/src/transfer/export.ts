import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertAbsoluteDir, assertRefName, assertSha } from "../git/index.ts";
import { DEFAULT_LIMITS } from "./bundle.ts";
import type { TransferLimits } from "./bundle.ts";
import { TransferError } from "./errors.ts";
import { brief, execOn, gitCmd } from "./runner.ts";
import type { Runner } from "./runner.ts";

export interface ExportOptions {
  /** The ref to bundle in the workspace, e.g. `refs/heads/kiln/T-1`. */
  ref: string;
  /** The SHA the engine assigned. It becomes the bundle's prerequisite, so only new objects travel. */
  assignedSha: string;
  workDir?: string;
  limits?: Partial<TransferLimits>;
  /** Private directory for the bundle file (the engine gives one under `$KILN_HOME`). Created 0700 when missing; `sweepQuarantine` removes leftovers of a crash. */
  tmpDir: string;
}

export interface ExportedBundle {
  /** Where the runner's tip points now. */
  tip: string;
  /** Path of the bundle file, or null when `tip` is the assigned SHA and there is nothing to send. */
  path: string | null;
  bytes: number;
  /** Remove the private temp directory. Call it when done, also after an error from the receiver. */
  dispose: () => Promise<void>;
}

const noop = async (): Promise<void> => undefined;

/**
 * Run `git bundle create - <ref> ^<assigned>` in the runner and store its stdout in a private temp file on
 * the host (0700 directory, 0600 file, exclusive create). The stream is cut off at `maxBundleBytes`: the
 * runner is killed and restarted by execInContainer and the call fails with BUNDLE_TOO_LARGE. The file is
 * hostile until {@link receiveBundle} has checked it.
 */
export async function exportBundle(runner: Runner, opts: ExportOptions): Promise<ExportedBundle> {
  assertRefName(opts.ref, "ref");
  if (!opts.ref.startsWith("refs/heads/")) throw new TypeError("ref must start with refs/heads/");
  const assigned = assertSha(opts.assignedSha, "assignedSha");
  const workDir = assertAbsoluteDir(opts.workDir ?? "/work", "workDir");
  const limits: TransferLimits = { ...DEFAULT_LIMITS, ...opts.limits };

  const rp = await execOn(runner, { args: gitCmd(workDir, ["rev-parse", "--verify", "--quiet", `${opts.ref}^{commit}`]) }, limits.timeoutMs);
  const tip = rp.stdout.toString("utf8").trim();
  if (rp.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(tip)) throw new TransferError("BUNDLE_CREATE_FAILED", `${opts.ref} is not a commit in the workspace`);
  if (tip === assigned) return { tip, path: null, bytes: 0, dispose: noop };

  const base = opts.tmpDir;
  let dir: string;
  let fd: number;
  const file = (d: string): string => join(d, "out.bundle");
  try {
    await mkdir(base, { recursive: true, mode: 0o700 });
    dir = await mkdtemp(join(base, "kiln-bundle-"));
    fd = openSync(file(dir), "wx", 0o600);
  } catch {
    throw new TransferError("TEMP_FILE_FAILED", "cannot create the private bundle file");
  }
  const dispose = async (): Promise<void> => { await rm(dir, { recursive: true, force: true }); };
  let bytes = 0;
  try {
    const r = await execOn(runner, {
      args: gitCmd(workDir, ["bundle", "create", "--quiet", "-", opts.ref, `^${assigned}`]),
      maxOutputBytes: limits.maxBundleBytes,
      onStdout: (chunk) => { writeSync(fd, chunk); bytes += chunk.length; },
    }, limits.timeoutMs);
    if (r.truncated) throw new TransferError("BUNDLE_TOO_LARGE", `bundle stream is longer than ${limits.maxBundleBytes} bytes`);
    if (r.exitCode !== 0) throw new TransferError("BUNDLE_CREATE_FAILED", `git bundle create failed: ${brief(r.stderr)}`);
  } catch (e) {
    closeSync(fd);
    await dispose();
    throw e;
  }
  closeSync(fd);
  return { tip, path: file(dir), bytes, dispose };
}
