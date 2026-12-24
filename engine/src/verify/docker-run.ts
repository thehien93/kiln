import { createHash } from "node:crypto";
import { DockerCommandError, createContainer, dropRunDatabase, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, ContainerSpec, Limits, Slot } from "../workspace/index.ts";
import { docker, runDocker } from "../workspace/docker-cli.ts";
import { VerifyInputError } from "./errors.ts";

/** What one verify run created, by id. Cleanup removes exactly this. */
export interface RunCtx {
  id: string;
  slot: Slot;
  bin?: string;
  image: string;
  limits?: Partial<Limits>;
  /** Overrides `limits` for the helper containers that read the head's tree (integrity, prepare). */
  helperLimits?: Partial<Limits>;
  made: { containers: string[]; volumes: string[] };
  /** Undo steps of things that live outside docker resources of this run (the run database). Run first by cleanupCtx. */
  undo?: Array<() => Promise<void>>;
  /** Timeout of the `docker events` query after a failed exit; default 20 s. Tests shorten it. */
  eventsTimeoutMs?: number;
}

export interface MainResult {
  /** Exit code of the container's top-level process; null when it timed out. */
  exitCode: number | null;
  timedOut: boolean;
  oomKilled: boolean;
  /** Last lines of the container's output: untrusted text, for a human reading a failure. */
  logTail: string;
}

const LOG_TAIL_BYTES = 4000;
/** A docker call that only removes, inspects or lists must answer in this time; a call that hangs is a failed call, never a wait without end. */
export const DOCKER_CALL_MS = 60_000;

export function labelsFor(ctx: RunCtx, role: string): Record<string, string> {
  return { ...ctx.slot.labels, "kiln.role": `verify-${role}`, "kiln.verify": ctx.id };
}

export function nameFor(ctx: RunCtx, role: string): string {
  return `kiln.${ctx.slot.key}.v-${ctx.id}.${role}`;
}

/** Create a labelled volume. `opts` are extra `--opt` pairs (a tmpfs volume with a size limit). */
export async function makeVolume(ctx: RunCtx, role: string, opts: readonly string[] = []): Promise<string> {
  const name = nameFor(ctx, role);
  const args = ["volume", "create", ...Object.entries(labelsFor(ctx, role)).flatMap(([k, v]) => ["--label", `${k}=${v}`])];
  for (const o of opts) args.push("--opt", o);
  await docker([...args, name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS });
  ctx.made.volumes.push(name);
  return name;
}

type Spec = Omit<ContainerSpec, "name" | "image" | "labels" | "bin" | "limits"> & { limits?: Partial<Limits> };

/** Create (not start) a labelled container with the hardening of createContainer and the limits of the run. */
export async function makeContainer(ctx: RunCtx, role: string, spec: Spec): Promise<ContainerHandle> {
  const handle = await createContainer({
    ...spec, name: nameFor(ctx, role), image: ctx.image, labels: labelsFor(ctx, role), bin: ctx.bin, limits: { ...ctx.limits, ...spec.limits },
  });
  ctx.made.containers.push(handle.id ?? handle.name);
  return handle;
}

/**
 * The run database of a verify id (W2-04 name rule `[a-z][a-z0-9_]{0,40}`), derived so that cleanupVerify can drop it
 * when the engine died without running its undo steps. A hash, so two ids never share a name by character mapping.
 */
export function runDatabaseName(verifyId: string): string {
  return `run_${createHash("sha256").update(verifyId).digest("hex").slice(0, 24)}`;
}

/** Kill every process of the container and remove it with its anonymous volumes. A missing container is fine. */
export async function removeContainer(ctx: RunCtx, c: ContainerHandle): Promise<void> {
  const r = await runDocker(["rm", "-f", "--volumes", c.id ?? c.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS });
  if (r.exitCode !== 0 && !/No such container/i.test(r.stderr.toString())) throw new Error(`docker rm of ${c.name} failed: ${r.stderr.toString().slice(0, 300)}`);
}

/** The last lines of the container output, control characters replaced: untrusted text for a person. */
export async function logTail(ctx: RunCtx, c: ContainerHandle): Promise<string> {
  const r = await runDocker(["logs", "--tail", "60", c.name], { bin: ctx.bin, maxOutputBytes: 256 * 1024, timeoutMs: DOCKER_CALL_MS }).catch(() => undefined);
  if (!r) return "";
  const text = Buffer.concat([r.stdout, r.stderr]).toString("utf8");
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "?").slice(-LOG_TAIL_BYTES);
}

/**
 * Start the container and wait for its top-level process. The verdict is the exit code `docker wait`
 * reports. On timeout the container is killed. Throws when docker itself fails (start, wait, inspect).
 */
export async function runMain(ctx: RunCtx, c: ContainerHandle, timeoutMs: number): Promise<MainResult> {
  const startedSec = Math.floor(Date.now() / 1000);
  await startContainer(c);
  const w = await runDocker(["wait", c.name], { bin: ctx.bin, timeoutMs, maxOutputBytes: 1024 });
  let exitCode: number | null = null;
  if (w.timedOut) {
    await runDocker(["kill", "--signal", "KILL", c.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS });
  } else {
    const code = w.stdout.toString().trim();
    if (w.exitCode !== 0 || !/^\d{1,3}$/.test(code)) throw new Error(`docker wait on ${c.name} failed (exit ${w.exitCode}): ${w.stderr.toString().slice(0, 300)}`);
    exitCode = Number(code);
  }
  const oom = (await docker(["inspect", "--format", "{{.State.OOMKilled}}", c.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS })) === "true";
  if (exitCode !== null && exitCode !== 0 && !oom && (await killedFromOutside(ctx, c, startedSec))) {
    throw new Error(`container ${c.name} was killed from outside (exit ${exitCode}, not an out-of-memory kill, not by this engine)`);
  }
  return { exitCode, timedOut: w.timedOut, oomKilled: oom, logTail: await logTail(ctx, c) };
}

/**
 * A non-zero exit without OOM has two kinds of cause: the code under test ended itself (an exit code, or a
 * signal it sent to itself or its parent: the top-level process is a child of the init process, so it can
 * be killed from inside; that is a fail), or someone outside sent a signal through the docker API
 * (`docker kill`, `docker stop`, any signal: 129 for HUP, 137, 143 ...: an infrastructure fault). The docker
 * event stream tells them apart: only the second leaves a `kill` event for the container, and the head has
 * no docker socket to create one. This engine sends one only on a timeout, which is handled before this
 * check. A query that times out or fails says nothing about the answer, so it throws.
 */
export async function killedFromOutside(ctx: RunCtx, c: ContainerHandle, sinceSec: number): Promise<boolean> {
  const r = await runDocker(["events", "--since", String(sinceSec), "--until", String(Math.floor(Date.now() / 1000) + 1), "--filter", `container=${c.id ?? c.name}`, "--filter", "event=kill", "--format", "{{.Action}}"], { bin: ctx.bin, timeoutMs: ctx.eventsTimeoutMs ?? 20_000, maxOutputBytes: 64 * 1024 });
  if (r.timedOut) throw new Error(`docker events for ${c.name} timed out: cannot tell whether it was killed from outside`);
  if (r.exitCode !== 0) throw new Error(`docker events failed: ${r.stderr.toString().slice(0, 200)}`);
  return r.stdout.toString().includes("kill");
}

/**
 * How often a helper that reads the head's tree may be killed by the kernel (exit 137, no `kill` event, no OOMKilled flag) before
 * the head is blamed. Docker reports OOMKilled only on some hosts (on Linux with cgroup v2 and an init process the flag can be
 * false although the kernel killed the process), so the decision must not rest on it. A kill that docker did not send is a
 * memory kill of the process; one host hiccup passes on the second try, while a tree that does it every time costs the head,
 * never an endless free infrastructure retry.
 */
export const KERNEL_KILL_ATTEMPTS = 3;

/** Exit 137 of a helper that nobody killed through the docker API: the kernel did, for memory. */
export async function killedByKernel(ctx: RunCtx, c: ContainerHandle, exitCode: number | null, sinceSec: number): Promise<boolean> {
  return exitCode === 137 && !(await killedFromOutside(ctx, c, sinceSec));
}

/** Remove everything this run created, by id. Returns false when something is left. */
export async function cleanupCtx(ctx: RunCtx): Promise<boolean> {
  let ok = true;
  for (const undo of [...(ctx.undo ?? [])].reverse()) await undo().catch(() => { ok = false; });
  for (const id of [...ctx.made.containers].reverse()) {
    await removeContainer(ctx, { name: id, secrets: [] }).catch(() => { ok = false; });
  }
  for (const v of ctx.made.volumes) {
    const r = await runDocker(["volume", "rm", "--force", v], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS }).catch(() => undefined);
    if (!r || (r.exitCode !== 0 && !/No such volume/i.test(r.stderr.toString()))) ok = false;
  }
  return ok;
}

/**
 * Remove every container and volume labelled `kiln.verify=<id>`, by id, and, when `slot` is given (a slot made with `database: true`), the run database of that id
 * (runDatabaseName). For a run whose process died before cleanup (destroySlot would also remove them: they carry the
 * slot label). Throws when some remain.
 */
export async function cleanupVerify(verifyId: string, opts: { bin?: string; slot?: Slot } = {}): Promise<void> {
  if (opts.slot !== undefined) await dropRunDatabase(opts.slot, runDatabaseName(verifyId));
  const f = ["--filter", `label=kiln.verify=${verifyId}`];
  const list = async (args: string[]): Promise<string[]> => (await docker([...args, ...f], { bin: opts.bin, timeoutMs: DOCKER_CALL_MS })).split("\n").filter(Boolean);
  for (const id of await list(["ps", "-aq"])) await runDocker(["rm", "-f", "--volumes", id], { bin: opts.bin, timeoutMs: DOCKER_CALL_MS });
  for (const name of await list(["volume", "ls", "-q"])) await runDocker(["volume", "rm", "--force", name], { bin: opts.bin, timeoutMs: DOCKER_CALL_MS });
  const left = [...(await list(["ps", "-aq"])), ...(await list(["volume", "ls", "-q"]))];
  if (left.length > 0) throw new Error(`verify ${verifyId} left resources: ${left.join(", ")}`);
}

/**
 * Claim a caller-chosen verifyId atomically. Docker refuses to create a second container with the same
 * name, so creating the (never started) `claim` container is the claim: of two runs with one id exactly one
 * gets it, the other is refused before it creates or shares anything. A volume cannot be the claim
 * (`docker volume create` of an existing name succeeds and would hand the new run the old run's checkout)
 * and a `docker ps` check before creating lets both through. Leftover volumes of a crashed run without a
 * container are refused after the claim. The claim is in `ctx.made`, so cleanup removes it.
 */
export async function claimId(ctx: RunCtx): Promise<void> {
  try {
    await makeContainer(ctx, "claim", { network: "none", command: ["sleep", "infinity"] });
  } catch (e) {
    if (e instanceof DockerCommandError && /already in use|Conflict/i.test(e.stderr)) {
      throw new VerifyInputError(`verifyId ${ctx.id} already has resources (a run still going, or leftovers of a crash); run cleanupVerify first or use another id`);
    }
    throw e;
  }
  const left = (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${ctx.id}`], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS })).split("\n").filter(Boolean);
  if (left.length > 0) throw new VerifyInputError(`verifyId ${ctx.id} already has resources (${left.length} volumes); run cleanupVerify first or use another id`);
}
