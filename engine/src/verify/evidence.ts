import { ContractError, loadVerifyResult } from "../contract/index.ts";
import type { VerifyResult } from "../contract/index.ts";
import { docker, runDocker } from "../workspace/docker-cli.ts";
import { DOCKER_CALL_MS, KERNEL_KILL_ATTEMPTS, killedByKernel, makeContainer, removeContainer } from "./docker-run.ts";
import type { RunCtx } from "./docker-run.ts";

export type Evidence =
  | { state: "valid"; result: VerifyResult }
  | { state: "unusable"; reason: string };

export const MAX_EVIDENCE_BYTES = 64 * 1024;
const READ_TIMEOUT_MS = 30_000;
const REASONS: Readonly<Record<number, string>> = {
  10: "verify.json is missing",
  11: "verify.json is not a regular file (symlink, directory, FIFO or device)",
  12: "verify.json is larger than the limit",
  13: "verify.json could not be read",
};

/**
 * Spec 7.4: read verify.json through a new helper container with no network and the evidence volume
 * read-only, after the verify container is gone. The engine never touches the volume itself (I7). The
 * helper opens the file without following a symlink and without blocking on a FIFO, and prints at most
 * `maxBytes`; the host bounds its own read too and has a timeout. Whatever is wrong with the file, the
 * answer is "unusable" and never a pass. Infrastructure failures (cannot create or start the helper) throw.
 */
export async function readEvidence(ctx: RunCtx, evidenceVolume: string, maxBytes = MAX_EVIDENCE_BYTES): Promise<Evidence> {
  const helper = await makeContainer(ctx, "reader", {
    network: "none", user: "10001:10001", workdir: "/", ...(ctx.helperLimits ? { limits: ctx.helperLimits } : {}),
    mounts: [{ type: "volume", source: evidenceVolume, target: "/evidence", readonly: true }],
    command: ["node", "/opt/kiln/kiln-read-evidence.mjs", "/evidence", "verify.json", String(maxBytes)],
  });
  try {
    let r: Awaited<ReturnType<typeof runDocker>>;
    for (let attempt = 1; ; attempt++) {
      const startedSec = Math.floor(Date.now() / 1000);
      r = await runDocker(["start", "-a", helper.name], { bin: ctx.bin, timeoutMs: READ_TIMEOUT_MS, maxOutputBytes: maxBytes + 1024 });
      if (r.timedOut || r.exitCode === 0 || attempt >= KERNEL_KILL_ATTEMPTS || !(await killedByKernel(ctx, helper, r.exitCode, startedSec))) break;
    }
    if (r.timedOut) return { state: "unusable", reason: "reading verify.json timed out" };
    if (r.truncated) return { state: "unusable", reason: REASONS[12]! };
    // The file is the head's: a reader that is killed for memory on it is a fail (unusable evidence), not an infrastructure error (L88).
    // The reader holds at most maxBytes and counts while it reads; it walks no directory. The OOMKilled flag is not given on every
    // host, so exit 137 that nobody sent through docker counts the same (after KERNEL_KILL_ATTEMPTS tries, in the loop above).
    const flagged = r.exitCode !== 0 && (await docker(["inspect", "--format", "{{.State.OOMKilled}}", helper.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS })) === "true";
    if (flagged || (await killedByKernel(ctx, helper, r.exitCode, 0))) return { state: "unusable", reason: "reading verify.json ran out of memory" };
    if (r.exitCode !== 0) {
      const reason = REASONS[r.exitCode ?? -1];
      if (reason === undefined) throw new Error(`evidence reader failed with exit ${r.exitCode}: ${r.stderr.toString().slice(0, 300)}`);
      return { state: "unusable", reason };
    }
    return parseEvidence(r.stdout, maxBytes);
  } finally {
    await removeContainer(ctx, helper).catch(() => {});
  }
}

export function parseEvidence(bytes: Buffer, maxBytes = MAX_EVIDENCE_BYTES): Evidence {
  try {
    return { state: "valid", result: loadVerifyResult(bytes.toString("utf8"), { maxBytes }) };
  } catch (e) {
    if (e instanceof ContractError) return { state: "unusable", reason: `verify.json is not valid: ${e.message.slice(0, 300)}` };
    throw e;
  }
}
