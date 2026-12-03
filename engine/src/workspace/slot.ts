import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { connectNetwork, createContainer, RUNNER_UID, startContainer } from "./container.ts";
import type { ContainerHandle, Limits } from "./container.ts";
import { docker } from "./docker-cli.ts";
import { secretsOf, validateEnv } from "./env.ts";
import { InvalidSpecError, ProxyStartError, SlotCreateError, SlotDestroyError } from "./errors.ts";
import { ensureRunnerImage } from "./image.ts";

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ALLOW = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:\d{1,5}$/;
const PROXY_PORT = 3128;

export interface SlotOptions {
  projectId: string;
  slotId: string;
  /** Absolute path of mirror.git on the host. Mounted read-only at /mirror.git. */
  mirrorPath: string;
  /** Env of the runner. Nothing else from the host gets in. May hold the model key. */
  env: Readonly<Record<string, string>>;
  /** Exact "host:port" entries the proxy lets through, e.g. "api.anthropic.com:443". */
  allowlist: readonly string[];
  limits?: Partial<Limits>;
  /** Image tag; default is ensureRunnerImage(). */
  image?: string;
  /** Extra labels on every resource of the slot (tests use kiln.test=<id>). Cannot override kiln.* slot labels. */
  labels?: Readonly<Record<string, string>>;
  /** docker binary; tests point this at a fake. */
  bin?: string;
}

export interface Slot {
  projectId: string;
  slotId: string;
  /** Value of the kiln.slot label: `<projectId>.<slotId>`. */
  key: string;
  runner: ContainerHandle;
  proxy: ContainerHandle;
  /** The --internal network of the slot: the only network of the runner. Containers of other kinds (#15) join it. */
  network: string;
  egressNetwork: string;
  /** Named volume mounted at /work in the runner. */
  workVolume: string;
  /** Labels every resource of this slot carries, for creating more containers that destroy will also remove. */
  labels: Readonly<Record<string, string>>;
}

export interface SlotInfo {
  projectId: string;
  slotId: string;
  containers: Array<{ id: string; name: string; role: string; running: boolean }>;
  networks: string[];
  volumes: string[];
}

function check(opts: Pick<SlotOptions, "projectId" | "slotId">): void {
  for (const [what, v] of [["projectId", opts.projectId], ["slotId", opts.slotId]] as const) {
    if (!ID.test(v)) throw new InvalidSpecError(`${what} must match ${ID}: ${JSON.stringify(v)}`);
  }
}

export function normalizeAllowlist(list: readonly string[]): string[] {
  return list.map((e) => {
    const entry = e.toLowerCase();
    const port = Number(entry.slice(entry.lastIndexOf(":") + 1));
    if (!ALLOW.test(entry) || port < 1 || port > 65535) throw new InvalidSpecError(`allowlist entry must be host:port: ${JSON.stringify(e)}`);
    return entry;
  });
}

/** Names of the resources of a slot. Deterministic, so a slot found after a crash can be used again. */
export function openSlot(projectId: string, slotId: string, opts: { bin?: string; env?: Readonly<Record<string, string>>; labels?: Readonly<Record<string, string>> } = {}): Slot {
  check({ projectId, slotId });
  const key = `${projectId}.${slotId}`;
  const base = `kiln.${key}`;
  const secrets = secretsOf(opts.env ?? {});
  return {
    projectId, slotId, key,
    runner: { name: `${base}.runner`, bin: opts.bin, secrets },
    proxy: { name: `${base}.proxy`, bin: opts.bin, secrets: [] },
    network: `${base}.net`, egressNetwork: `${base}.out`, workVolume: `${base}.work`,
    labels: { ...opts.labels, "kiln.slot": key, "kiln.project": projectId },
  };
}

async function waitProxy(slot: Slot): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const logs = await docker(["logs", slot.proxy.name], { bin: slot.proxy.bin }).catch(() => "");
    if (logs.includes("listening")) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new ProxyStartError(`egress proxy of ${slot.key} did not start within 20 s`);
}

async function mirrorDir(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new InvalidSpecError("mirrorPath must be absolute");
  const real = await realpath(path).catch(() => {
    throw new InvalidSpecError(`mirrorPath does not exist: ${path}`);
  });
  if (!(await stat(real)).isDirectory()) throw new InvalidSpecError("mirrorPath must be a directory");
  return real;
}

async function startProxy(slot: Slot, image: string, allow: string[], labels: Record<string, string>, bin?: string): Promise<void> {
  await createContainer({
    name: slot.proxy.name, image, labels, network: slot.network, networkAlias: "proxy", bin,
    env: { ALLOW: allow.join(","), PORT: String(PROXY_PORT) }, user: String(RUNNER_UID),
    limits: { memory: "256m", pids: 128, cpus: 0.5 }, entrypoint: "node", command: ["/opt/kiln/egress-proxy.ts"],
  });
  await connectNetwork(slot.proxy, slot.egressNetwork);
  await startContainer(slot.proxy);
  await waitProxy(slot);
}

async function startRunner(slot: Slot, image: string, mirror: string, opts: SlotOptions, labels: Record<string, string>): Promise<void> {
  const proxyUrl = `http://proxy:${PROXY_PORT}`;
  const noProxy = "localhost,127.0.0.1";
  await createContainer({
    name: slot.runner.name, image, labels, network: slot.network, bin: opts.bin,
    env: { ...opts.env, HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl, NO_PROXY: noProxy, no_proxy: noProxy },
    user: `${RUNNER_UID}:${RUNNER_UID}`, workdir: "/work", limits: opts.limits, command: ["sleep", "infinity"],
    mounts: [
      { type: "volume", source: slot.workVolume, target: "/work" },
      { type: "bind", source: mirror, target: "/mirror.git", readonly: true },
    ],
    tmpfs: [{ target: "/home/kiln", sizeMb: 256, uid: RUNNER_UID }, { target: "/tmp", sizeMb: 512, uid: RUNNER_UID }],
  });
  await startContainer(slot.runner);
}

/**
 * Create the slot: an --internal network, an egress network, a work volume, the egress proxy
 * (own container, on both networks) and the runner (internal network only, mirror.git read-only).
 * On any failure everything created so far is removed again.
 */
export async function createSlot(opts: SlotOptions): Promise<Slot> {
  check(opts);
  validateEnv(opts.env);
  const allow = normalizeAllowlist(opts.allowlist);
  const mirror = await mirrorDir(opts.mirrorPath);
  const slot = openSlot(opts.projectId, opts.slotId, { bin: opts.bin, env: opts.env, labels: opts.labels });
  const image = opts.image ?? (await ensureRunnerImage({ bin: opts.bin, labels: opts.labels }));
  const lab = (role: string): Record<string, string> => ({ ...slot.labels, "kiln.role": role });
  const labelArgs = (role: string): string[] => Object.entries(lab(role)).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const o = { bin: opts.bin };
  try {
    await docker(["network", "create", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", ...labelArgs("net"), slot.network], o);
    await docker(["network", "create", ...labelArgs("out"), slot.egressNetwork], o);
    await docker(["volume", "create", ...labelArgs("work"), slot.workVolume], o);
    await startProxy(slot, image, allow, lab("proxy"), opts.bin);
    await startRunner(slot, image, mirror, opts, lab("runner"));
  } catch (e) {
    let cleanupFailed = false;
    await destroySlot(opts.projectId, opts.slotId, { bin: opts.bin }).catch(() => { cleanupFailed = true; });
    const msg = e instanceof Error ? e.message : String(e);
    throw new SlotCreateError(`creating slot ${slot.key} failed: ${msg}`, cleanupFailed);
  }
  return slot;
}

async function ids(args: string[], bin?: string): Promise<string[]> {
  return (await docker(args, { bin })).split("\n").filter(Boolean);
}

function labelFilter(key: string): string[] {
  return ["--filter", `label=kiln.slot=${key}`];
}

/** Remove every container, network and volume labelled for the slot. Safe to call twice or for a slot that never existed. */
export async function destroySlot(projectId: string, slotId: string, opts: { bin?: string } = {}): Promise<void> {
  check({ projectId, slotId });
  const key = `${projectId}.${slotId}`;
  const f = labelFilter(key);
  const o = { bin: opts.bin };
  const errors: string[] = [];
  const attempt = async (args: string[]): Promise<void> => {
    await docker(args, o).catch((e: unknown) => { errors.push(e instanceof Error ? e.message : String(e)); });
  };
  for (const id of await ids(["ps", "-aq", ...f], opts.bin)) await attempt(["rm", "-f", "--volumes", id]);
  for (const id of await ids(["network", "ls", "-q", ...f], opts.bin)) await attempt(["network", "rm", id]);
  for (const name of await ids(["volume", "ls", "-q", ...f], opts.bin)) await attempt(["volume", "rm", "--force", name]);
  const left = [
    ...(await ids(["ps", "-aq", ...f], opts.bin)).map((i) => `container ${i}`),
    ...(await ids(["network", "ls", "-q", ...f], opts.bin)).map((i) => `network ${i}`),
    ...(await ids(["volume", "ls", "-q", ...f], opts.bin)).map((i) => `volume ${i}`),
  ];
  if (left.length > 0) throw new SlotDestroyError(left);
}

function parseKey(key: string): { projectId: string; slotId: string } | undefined {
  const [projectId, slotId, extra] = key.split(".");
  return projectId && slotId && extra === undefined ? { projectId, slotId } : undefined;
}

/**
 * Every slot that still has a container, network or volume, found by label. Use after an engine
 * crash. `labels` narrows the search further (tests pass { "kiln.test": id }).
 */
export async function listSlots(opts: { bin?: string; labels?: Readonly<Record<string, string>> } = {}): Promise<SlotInfo[]> {
  const extra = Object.entries(opts.labels ?? {}).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]);
  const f = ["--filter", "label=kiln.slot", ...extra];
  const rows = async (args: string[]): Promise<string[][]> => (await ids(args, opts.bin)).map((l) => l.split("\t"));
  const out = new Map<string, SlotInfo>();
  const get = (key: string): SlotInfo | undefined => {
    const k = parseKey(key);
    if (!k) return undefined;
    if (!out.has(key)) out.set(key, { ...k, containers: [], networks: [], volumes: [] });
    return out.get(key);
  };
  const lbl = '{{.Label "kiln.slot"}}';
  for (const [id, name, state, key, role] of await rows(["ps", "-a", ...f, "--format", `{{.ID}}\t{{.Names}}\t{{.State}}\t${lbl}\t{{.Label "kiln.role"}}`])) {
    get(key ?? "")?.containers.push({ id: id ?? "", name: name ?? "", role: role ?? "", running: state === "running" });
  }
  for (const [name, key] of await rows(["network", "ls", ...f, "--format", `{{.Name}}\t${lbl}`])) get(key ?? "")?.networks.push(name ?? "");
  for (const [name, key] of await rows(["volume", "ls", ...f, "--format", `{{.Name}}\t${lbl}`])) get(key ?? "")?.volumes.push(name ?? "");
  return [...out.values()];
}

export async function findSlot(projectId: string, slotId: string, opts: { bin?: string } = {}): Promise<SlotInfo | undefined> {
  check({ projectId, slotId });
  return (await listSlots(opts)).find((s) => s.projectId === projectId && s.slotId === slotId);
}
