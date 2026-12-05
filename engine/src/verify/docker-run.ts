import { createContainer, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, ContainerSpec, Limits, Slot } from "../workspace/index.ts";
import { docker, runDocker } from "../workspace/docker-cli.ts";

/** What one verify run created, by id. Cleanup removes exactly this. */
export interface RunCtx {
  id: string;
  slot: Slot;
  bin?: string;
  image: string;
  limits?: Partial<Limits>;
  made: { containers: string[]; volumes: string[] };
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
  await docker([...args, name], { bin: ctx.bin });
  ctx.made.volumes.push(name);
  return name;
}

type Spec = Omit<ContainerSpec, "name" | "image" | "labels" | "bin" | "limits">;

/** Create (not start) a labelled container with the hardening of createContainer and the limits of the run. */
export async function makeContainer(ctx: RunCtx, role: string, spec: Spec): Promise<ContainerHandle> {
  const handle = await createContainer({
    ...spec, name: nameFor(ctx, role), image: ctx.image, labels: labelsFor(ctx, role), bin: ctx.bin, limits: ctx.limits,
  });
  ctx.made.containers.push(handle.id ?? handle.name);
  return handle;
}

/** Kill every process of the container and remove it with its anonymous volumes. A missing container is fine. */
export async function removeContainer(ctx: RunCtx, c: ContainerHandle): Promise<void> {
  const r = await runDocker(["rm", "-f", "--volumes", c.id ?? c.name], { bin: ctx.bin });
  if (r.exitCode !== 0 && !/No such container/i.test(r.stderr.toString())) throw new Error(`docker rm of ${c.name} failed: ${r.stderr.toString().slice(0, 300)}`);
}

async function logTail(ctx: RunCtx, c: ContainerHandle): Promise<string> {
  const r = await runDocker(["logs", "--tail", "60", c.name], { bin: ctx.bin, maxOutputBytes: 256 * 1024 }).catch(() => undefined);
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
  await startContainer(c);
  const w = await runDocker(["wait", c.name], { bin: ctx.bin, timeoutMs, maxOutputBytes: 1024 });
  let exitCode: number | null = null;
  if (w.timedOut) {
    await runDocker(["kill", "--signal", "KILL", c.name], { bin: ctx.bin });
  } else {
    const code = w.stdout.toString().trim();
    if (w.exitCode !== 0 || !/^\d{1,3}$/.test(code)) throw new Error(`docker wait on ${c.name} failed (exit ${w.exitCode}): ${w.stderr.toString().slice(0, 300)}`);
    exitCode = Number(code);
  }
  const oom = await docker(["inspect", "--format", "{{.State.OOMKilled}}", c.name], { bin: ctx.bin });
  return { exitCode, timedOut: w.timedOut, oomKilled: oom === "true", logTail: await logTail(ctx, c) };
}

/** Remove everything this run created, by id. Returns false when something is left. */
export async function cleanupCtx(ctx: RunCtx): Promise<boolean> {
  let ok = true;
  for (const id of [...ctx.made.containers].reverse()) {
    await removeContainer(ctx, { name: id, secrets: [] }).catch(() => { ok = false; });
  }
  for (const v of ctx.made.volumes) {
    const r = await runDocker(["volume", "rm", "--force", v], { bin: ctx.bin }).catch(() => undefined);
    if (!r || (r.exitCode !== 0 && !/No such volume/i.test(r.stderr.toString()))) ok = false;
  }
  return ok;
}

/**
 * Remove every container and volume labelled `kiln.verify=<id>`, by id. For a run whose process died
 * before cleanup (destroySlot would also remove them: they carry the slot label). Throws when some remain.
 */
export async function cleanupVerify(verifyId: string, opts: { bin?: string } = {}): Promise<void> {
  const f = ["--filter", `label=kiln.verify=${verifyId}`];
  const list = async (args: string[]): Promise<string[]> => (await docker([...args, ...f], { bin: opts.bin })).split("\n").filter(Boolean);
  for (const id of await list(["ps", "-aq"])) await runDocker(["rm", "-f", "--volumes", id], { bin: opts.bin });
  for (const name of await list(["volume", "ls", "-q"])) await runDocker(["volume", "rm", "--force", name], { bin: opts.bin });
  const left = [...(await list(["ps", "-aq"])), ...(await list(["volume", "ls", "-q"]))];
  if (left.length > 0) throw new Error(`verify ${verifyId} left resources: ${left.join(", ")}`);
}
