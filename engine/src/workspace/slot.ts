import { checkLimits, connectNetwork, createContainer, DEFAULT_LIMITS, RUNNER_UID, startContainer } from "./container.ts";
import type { ContainerHandle, Limits } from "./container.ts";
import { docker, runDocker } from "./docker-cli.ts";
import { secretsOf, validateEnv } from "./env.ts";
import { InvalidSpecError, ProxyStartError, SlotCreateError, SlotDestroyError, SlotExistsError, SlotNameConflictError } from "./errors.ts";
import { ensureRunnerImage } from "./image.ts";
import { withKeyLock } from "./lock.ts";
import { bareRepoDir } from "./mirror.ts";

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ALLOW = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:\d{1,5}$/;
const PROXY_PORT = 3128;

/**
 * The proxy variables of a container on the slot network. The network is the barrier; these only make
 * clients use the proxy. `noProxy` entries go after "localhost,127.0.0.1".
 */
export function proxyEnv(noProxy: readonly string[] = []): Record<string, string> {
  const url = `http://proxy:${PROXY_PORT}`;
  const list = ["localhost", "127.0.0.1", ...noProxy].join(",");
  return { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url, NO_PROXY: list, no_proxy: list };
}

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
  /**
   * Network aliases of other containers on the slot network (the app, the DB). They go into NO_PROXY
   * after "localhost,127.0.0.1", so a client that follows the proxy variables reaches them directly
   * instead of asking the proxy, which refuses them.
   */
  noProxy?: readonly string[];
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

/** What one createSlot call made, by id. Cleanup after a failure removes exactly this and nothing else. */
interface Made {
  containers: string[];
  networks: string[];
  volume?: string;
}

async function startProxy(slot: Slot, image: string, allow: string[], labels: Record<string, string>, made: Made, bin?: string): Promise<void> {
  const proxy = await createContainer({
    name: slot.proxy.name, image, labels, network: slot.network, networkAlias: "proxy", bin,
    env: { ALLOW: allow.join(","), PORT: String(PROXY_PORT) }, user: String(RUNNER_UID),
    limits: { memory: "256m", pids: 128, cpus: 0.5 }, entrypoint: "node", command: ["/opt/kiln/egress-proxy.ts"],
  });
  made.containers.push(proxy.id ?? slot.proxy.name);
  await connectNetwork(slot.proxy, slot.egressNetwork);
  await startContainer(slot.proxy);
  await waitProxy(slot);
}

async function startRunner(slot: Slot, image: string, mirror: string, opts: SlotOptions, labels: Record<string, string>, made: Made): Promise<void> {
  const runner = await createContainer({
    name: slot.runner.name, image, labels, network: slot.network, bin: opts.bin,
    env: { ...opts.env, ...proxyEnv(opts.noProxy) },
    user: `${RUNNER_UID}:${RUNNER_UID}`, workdir: "/work", limits: opts.limits, command: ["sleep", "infinity"],
    mounts: [
      { type: "volume", source: slot.workVolume, target: "/work" },
      { type: "bind", source: mirror, target: "/mirror.git", readonly: true },
    ],
    tmpfs: [{ target: "/home/kiln", sizeMb: 256, uid: RUNNER_UID }, { target: "/tmp", sizeMb: 512, uid: RUNNER_UID }],
  });
  made.containers.push(runner.id ?? slot.runner.name);
  await startContainer(slot.runner);
}

async function exists(kind: "container" | "volume" | "network", ref: string, bin?: string): Promise<boolean> {
  return (await runDocker([kind, "inspect", "--format", "{{.Name}}", ref], { bin })).exitCode === 0;
}

/** Create the claim network. If that fails because the name is taken, say whose it is and touch nothing. */
async function claim(slot: Slot, args: string[], bin?: string): Promise<string> {
  try {
    return await docker(["network", "create", ...args, slot.network], { bin });
  } catch (e) {
    const r = await runDocker(["network", "inspect", "--format", '{{index .Labels "kiln.slot"}}', slot.network], { bin });
    if (r.exitCode !== 0) throw e;
    if (r.stdout.toString().trim() === slot.key) throw new SlotExistsError(slot.key);
    throw new SlotNameConflictError(`network ${slot.network}`);
  }
}

async function removeMade(made: Made, bin?: string): Promise<boolean> {
  let ok = true;
  const rm = async (args: string[]): Promise<void> => { await docker(args, { bin }).catch(() => { ok = false; }); };
  for (const id of made.containers) await rm(["rm", "-f", "--volumes", id]);
  for (const id of made.networks) await rm(["network", "rm", id]);
  if (made.volume) await rm(["volume", "rm", "--force", made.volume]);
  return ok;
}

/** Every part must still exist and both containers must run. A destroy from another process can take parts away. */
async function verifyParts(made: Made, bin?: string): Promise<void> {
  const state = async (id: string): Promise<string> => (await runDocker(["inspect", "--format", "{{.State.Running}}", id], { bin })).stdout.toString().trim();
  for (const id of made.containers) if ((await state(id)) !== "true") throw new Error(`container ${id} is gone or stopped`);
  for (const id of made.networks) if (!(await exists("network", id, bin))) throw new Error(`network ${id} is gone`);
  if (made.volume && !(await exists("volume", made.volume, bin))) throw new Error(`volume ${made.volume} is gone`);
}

/**
 * Create the slot: an --internal network, an egress network, a work volume, the egress proxy
 * (own container, on both networks) and the runner (internal network only, mirror.git read-only).
 *
 * The internal network is the claim: Docker creates a name once, so of two concurrent calls for the same
 * slot exactly one proceeds and the other throws SLOT_EXISTS before touching anything. On a failure only
 * what this call created is removed, by id. Creates and destroys of one slot are serialized inside the
 * process; across processes the engine's task lock (one engine owns a slot at a time) is what covers it.
 * Before it returns, every part is checked by id again.
 */
export async function createSlot(opts: SlotOptions): Promise<Slot> {
  check(opts);
  return await withKeyLock(`${opts.projectId}.${opts.slotId}`, () => createLocked(opts));
}

async function createLocked(opts: SlotOptions): Promise<Slot> {
  validateEnv(opts.env);
  checkLimits({ ...DEFAULT_LIMITS, ...opts.limits });
  for (const n of opts.noProxy ?? []) {
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(n)) throw new InvalidSpecError(`noProxy entry must be a host name: ${JSON.stringify(n)}`);
  }
  const allow = normalizeAllowlist(opts.allowlist);
  const mirror = await bareRepoDir(opts.mirrorPath);
  const slot = openSlot(opts.projectId, opts.slotId, { bin: opts.bin, env: opts.env, labels: opts.labels });
  const image = opts.image ?? (await ensureRunnerImage({ bin: opts.bin, labels: opts.labels }));
  const lab = (role: string): Record<string, string> => ({ ...slot.labels, "kiln.role": role });
  const labelArgs = (role: string): string[] => Object.entries(lab(role)).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const made: Made = { containers: [], networks: [] };
  const bin = opts.bin;
  made.networks.push(await claim(slot, ["--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", ...labelArgs("net")], bin));
  try {
    for (const [kind, name] of [["container", slot.proxy.name], ["container", slot.runner.name], ["volume", slot.workVolume], ["network", slot.egressNetwork]] as const) {
      if (await exists(kind, name, bin)) throw new SlotNameConflictError(`${kind} ${name}`);
    }
    made.networks.push(await docker(["network", "create", ...labelArgs("out"), slot.egressNetwork], { bin }));
    await docker(["volume", "create", ...labelArgs("work"), slot.workVolume], { bin });
    made.volume = slot.workVolume;
    await startProxy(slot, image, allow, lab("proxy"), made, bin);
    await startRunner(slot, image, mirror, opts, lab("runner"), made);
    await verifyParts(made, bin);
  } catch (e) {
    const cleaned = await removeMade(made, bin);
    if (e instanceof SlotNameConflictError) throw e;
    throw new SlotCreateError(`creating slot ${slot.key} failed: ${e instanceof Error ? e.message : String(e)}`, !cleaned);
  }
  return slot;
}

async function ids(args: string[], bin?: string): Promise<string[]> {
  return (await docker(args, { bin })).split("\n").filter(Boolean);
}

function labelFilter(key: string): string[] {
  return ["--filter", `label=kiln.slot=${key}`];
}

/**
 * Remove every container, network and volume labelled for the slot, by id. Safe to call twice or for a
 * slot that never existed. Things that only share the slot's name, without its labels, are not touched.
 * Serialized with createSlot for the same slot.
 */
export async function destroySlot(projectId: string, slotId: string, opts: { bin?: string } = {}): Promise<void> {
  check({ projectId, slotId });
  await withKeyLock(`${projectId}.${slotId}`, () => destroyLocked(projectId, slotId, opts));
}

async function destroyLocked(projectId: string, slotId: string, opts: { bin?: string }): Promise<void> {
  const key = `${projectId}.${slotId}`;
  const f = labelFilter(key);
  const o = { bin: opts.bin };
  const attempt = async (args: string[]): Promise<void> => { await docker(args, o).catch(() => {}); };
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
