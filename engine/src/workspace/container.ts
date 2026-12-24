import { isAbsolute } from "node:path";
import { docker, quickLimit } from "./docker-cli.ts";
import { closeSync } from "node:fs";
import { ENV_FILE_FD_PATH, openEnvFd, secretsOf } from "./env.ts";
import { DockerCommandError, InvalidSpecError } from "./errors.ts";

export const RUNNER_UID = 10001;

export interface Mount {
  type: "volume" | "bind";
  /** Volume name, or absolute host path for a bind mount. */
  source: string;
  target: string;
  readonly?: boolean;
  /** Volumes only: mount this directory of the volume instead of its root (docker 26 or later). Relative, no `..`. */
  subpath?: string;
}
export interface TmpfsMount {
  target: string;
  sizeMb: number;
  /** Owner of the mount point; a fresh tmpfs is root-owned otherwise. */
  uid?: number;
}
export interface Limits {
  /** docker size such as "4g". Swap is set to the same value, so there is no swap. */
  memory: string;
  pids: number;
  cpus: number;
}
export const DEFAULT_LIMITS: Readonly<Limits> = { memory: "4g", pids: 512, cpus: 2 };

/**
 * One container. Hardening is not part of the spec and cannot be overridden: no capabilities,
 * no-new-privileges, read-only root filesystem, init process, no restart, default seccomp.
 */
export interface ContainerSpec {
  name: string;
  image: string;
  labels: Readonly<Record<string, string>>;
  network: string;
  networkAlias?: string;
  mounts?: readonly Mount[];
  tmpfs?: readonly TmpfsMount[];
  /** Goes into the container config (visible to `docker inspect` on the host), never into process arguments. */
  env?: Readonly<Record<string, string>>;
  user?: string;
  workdir?: string;
  limits?: Partial<Limits>;
  entrypoint?: string;
  command?: readonly string[];
  /** docker binary; tests point this at a fake. */
  bin?: string;
  /** Limit of the quick calls on this container (default DOCKER_QUICK_MS); tests pass a short one. */
  quickMs?: number;
}

/** What exec, kill and remove need to talk to a container. */
export interface ContainerHandle {
  name: string;
  /** Id docker returned from create (absent for handles rebuilt from a name). */
  id?: string;
  bin?: string;
  /** Limit of the quick calls on this container (default DOCKER_QUICK_MS); tests pass a short one. */
  quickMs?: number;
  /** Env values to scrub from error text. */
  secrets: readonly string[];
}

/** Throws InvalidSpecError for a limit that is zero, negative, unlimited or not a number. */
export function checkLimits(l: Limits): void {
  const bad = (what: string): never => { throw new InvalidSpecError(`limit ${what} must be a positive finite value (no zero, negative or unlimited)`); };
  if (!/^[1-9][0-9]*[bkmg]?$/i.test(String(l.memory))) bad("memory");
  if (!Number.isInteger(l.pids) || l.pids < 1 || l.pids > 4_194_304) bad("pids");
  if (!Number.isFinite(l.cpus) || l.cpus <= 0 || l.cpus > 1024) bad("cpus");
}

const BAD_PATH = /[,"\n\r\0]/;

function checkMount(m: Mount): void {
  if (!isAbsolute(m.target) || BAD_PATH.test(m.target)) throw new InvalidSpecError(`mount target is not valid: ${JSON.stringify(m.target)}`);
  if (m.type === "bind") {
    if (!isAbsolute(m.source) || BAD_PATH.test(m.source)) throw new InvalidSpecError(`bind source must be an absolute path without comma or quote: ${JSON.stringify(m.source)}`);
    if (/docker\.sock$/.test(m.source)) throw new InvalidSpecError("the docker socket cannot be mounted");
  } else if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(m.source)) {
    throw new InvalidSpecError(`volume name is not valid: ${JSON.stringify(m.source)}`);
  }
  if (m.subpath !== undefined) {
    const parts = m.subpath.split("/");
    const bad = m.type !== "volume" || m.subpath === "" || m.subpath.startsWith("/") || BAD_PATH.test(m.subpath) || parts.some((p) => p === "" || p === "." || p === "..");
    if (bad) throw new InvalidSpecError(`mount subpath must be a relative path inside a volume: ${JSON.stringify(m.subpath)}`);
  }
}

export function createArgs(spec: ContainerSpec, hasEnv: boolean): string[] {
  const limits = { ...DEFAULT_LIMITS, ...spec.limits };
  checkLimits(limits);
  for (const m of spec.mounts ?? []) checkMount(m);
  const args = ["create", "--name", spec.name, "--init", "--restart", "no", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--read-only", "--memory", limits.memory, "--memory-swap", limits.memory, "--pids-limit", String(limits.pids), "--cpus", String(limits.cpus),
    "--network", spec.network];
  if (spec.networkAlias) args.push("--network-alias", spec.networkAlias);
  for (const [k, v] of Object.entries(spec.labels)) args.push("--label", `${k}=${v}`);
  for (const m of spec.mounts ?? []) {
    args.push("--mount", `type=${m.type},source=${m.source},target=${m.target}${m.subpath ? `,volume-subpath=${m.subpath}` : ""}${m.readonly ? ",readonly" : ""}`);
  }
  for (const t of spec.tmpfs ?? []) {
    const own = t.uid === undefined ? "" : `,uid=${t.uid},gid=${t.uid},mode=0700`;
    args.push("--tmpfs", `${t.target}:rw,exec,nosuid,nodev,size=${t.sizeMb}m${own}`);
  }
  if (spec.user) args.push("--user", spec.user);
  if (spec.workdir) args.push("--workdir", spec.workdir);
  if (hasEnv) args.push("--env-file", ENV_FILE_FD_PATH);
  if (spec.entrypoint) args.push("--entrypoint", spec.entrypoint);
  args.push(spec.image, ...(spec.command ?? []));
  return args;
}

/** Create (not start) a container. Returns its handle, with the id docker gave it. */
export async function createContainer(spec: ContainerSpec): Promise<ContainerHandle> {
  const env = spec.env ?? {};
  const fd3 = openEnvFd(env);
  const secrets = secretsOf(env);
  try {
    const id = await docker(createArgs(spec, fd3 !== undefined), { bin: spec.bin, secrets, fd3, timeoutMs: quickLimit(spec) });
    return { name: spec.name, id, bin: spec.bin, secrets, quickMs: spec.quickMs };
  } finally {
    if (fd3 !== undefined) closeSync(fd3);
  }
}

export async function startContainer(c: ContainerHandle): Promise<void> {
  await docker(["start", c.name], { bin: c.bin, secrets: c.secrets, timeoutMs: quickLimit(c) });
}

export async function connectNetwork(c: ContainerHandle, network: string): Promise<void> {
  await docker(["network", "connect", network, c.name], { bin: c.bin, secrets: c.secrets, timeoutMs: quickLimit(c) });
}

export interface KillOptions {
  /** Start the container again after the kill (default true). New process tree, same volumes, empty tmpfs. */
  restart?: boolean;
}

/** Is the container running right now? A container that does not exist, or a docker that does not answer, is an error and never "no". */
export async function isContainerRunning(c: ContainerHandle): Promise<boolean> {
  const state = await docker(["inspect", "--format", "{{.State.Running}}", c.name], { bin: c.bin, secrets: c.secrets, timeoutMs: quickLimit(c) });
  if (state !== "true" && state !== "false") throw new DockerCommandError("inspect", null, `unexpected State.Running: ${JSON.stringify(state.slice(0, 40))}`);
  return state === "true";
}

// Calls for one container run one after the other: two callers (the kill of an exec and the freeze at the end of an evaluation) must not
// both see "running", then both kill, nor interleave a kill between the other's kill and start. Other processes are covered by the re-inspect below.
const queues = new Map<string, Promise<unknown>>();
function serialised<T>(name: string, f: () => Promise<T>): Promise<T> {
  const run = (queues.get(name) ?? Promise.resolve()).then(f, f);
  const tail = run.catch(() => undefined);
  queues.set(name, tail);
  void tail.then(() => { if (queues.get(name) === tail) queues.delete(name); });
  return run;
}

/**
 * Kill every process in the container, detached ones included, and keep the container and its volumes.
 * SIGKILL goes to the init process (PID 1) from outside; when PID 1 of a PID namespace dies the kernel
 * kills the rest of it, so `setsid` and double forks do not escape. Killing a `docker exec` client would not.
 * tmpfs mounts are emptied by the restart (spec 7.4 rule 2d).
 * Calls for the same container are serialised in this process. When the kill fails (another process may have
 * stopped the container between the inspect and the kill), the container is inspected again: only an answer
 * "not running" makes it a success; any other answer, or no answer, keeps the error of the kill.
 */
export function killContainerProcesses(c: ContainerHandle, opts: KillOptions = {}): Promise<void> {
  return serialised(c.name, async () => {
    const o = { bin: c.bin, secrets: c.secrets, timeoutMs: quickLimit(c) };
    if (await isContainerRunning(c)) {
      try {
        await docker(["kill", "--signal", "KILL", c.name], o);
      } catch (e) {
        const running = await isContainerRunning(c).then((r) => r, () => undefined);
        if (running !== false) throw e;
      }
    }
    if (opts.restart ?? true) await docker(["start", c.name], o);
  });
}
