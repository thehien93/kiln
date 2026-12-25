import { checkLimits, connectNetwork, createContainer, DEFAULT_LIMITS, RUNNER_UID, startContainer } from "./container.ts";
import type { ContainerHandle, Limits } from "./container.ts";
import { docker, quickLimit, runDockerChecked } from "./docker-cli.ts";
import { secretsOf, validateEnv } from "./env.ts";
import { DockerTimeoutError, InvalidSpecError, ProxyStartError, SlotCreateError, SlotDestroyError, SlotExistsError, SlotNameConflictError } from "./errors.ts";
import { ensureRunnerImage } from "./image.ts";
import { withKeyLock } from "./lock.ts";
import { bareRepoDir } from "./mirror.ts";
import { createRunDatabase, DB_ALIAS, dbNames, RUNNER_DB, startDb } from "./db.ts";
import { APP_ALIAS, GRADER_LANE, RUNNER_LANE, slotPorts } from "./ports.ts";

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
  /**
   * Create the slot's DB service (postgres on the slot network, alias `db`, own volume) and a database
   * `runner` for the runner. Its DATABASE_URL goes into the runner env and "db" into NO_PROXY. The `Env` of the runner container (what
   * `docker inspect` shows) therefore holds that URL with the password of the runner's own role; it opens nothing outside the database `runner`.
   */
  database?: boolean;
  /** TEST ONLY: an image for the DB service in place of the pinned `DB_IMAGE` (a test gives a missing one to see a service that does not start). Production never passes it. */
  dbImageForTests?: string;
  /** `workspace.ports`: base port per name. With `slotIndex` the runner env gets PORT (the "app" entry) and "app" goes into NO_PROXY. */
  ports?: Readonly<Record<string, number>>;
  /** Number of the slot (0, 1, ...). Ports are `base + slotIndex*10`. Required with `ports`. */
  slotIndex?: number;
  /** Image tag; default is ensureRunnerImage(). */
  image?: string;
  /** Extra labels on every resource of the slot (tests use kiln.test=<id>). Cannot override kiln.* slot labels. */
  labels?: Readonly<Record<string, string>>;
  /** docker binary; tests point this at a fake. */
  bin?: string;
  /** Limit of the quick docker calls (default DOCKER_QUICK_MS); tests pass a short one. */
  quickMs?: number;
}

export interface Slot {
  projectId: string;
  slotId: string;
  /** Value of the kiln.slot label: `<projectId>.<slotId>`. */
  key: string;
  runner: ContainerHandle;
  proxy: ContainerHandle;
  /** The DB service. Exists only for a slot created with `database: true`. */
  db: ContainerHandle;
  /** Ports of the runner's app per `ports` name (lane 0). Empty without `ports`. */
  ports: Readonly<Record<string, number>>;
  /** Ports of the graded app per name (lane 1): never equal to the runner's. See gradingEnv. */
  graderPorts: Readonly<Record<string, number>>;
  /** DATABASE_URL the runner got, for a slot created with `database: true`. */
  runnerDatabaseUrl?: string;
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
export function openSlot(projectId: string, slotId: string, opts: { bin?: string; quickMs?: number; env?: Readonly<Record<string, string>>; labels?: Readonly<Record<string, string>> } = {}): Slot {
  check({ projectId, slotId });
  const key = `${projectId}.${slotId}`;
  const base = `kiln.${key}`;
  const secrets = secretsOf(opts.env ?? {});
  return {
    projectId, slotId, key,
    runner: { name: `${base}.runner`, bin: opts.bin, quickMs: opts.quickMs, secrets },
    proxy: { name: `${base}.proxy`, bin: opts.bin, quickMs: opts.quickMs, secrets: [] },
    db: { name: dbNames(key).container, bin: opts.bin, quickMs: opts.quickMs, secrets: [] }, ports: {}, graderPorts: {},
    network: `${base}.net`, egressNetwork: `${base}.out`, workVolume: `${base}.work`,
    labels: { ...opts.labels, "kiln.slot": key, "kiln.project": projectId },
  };
}

async function waitProxy(slot: Slot): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const logs = await docker(["logs", slot.proxy.name], { bin: slot.proxy.bin, timeoutMs: quickLimit(slot.proxy) }).catch(() => "");
    if (logs.includes("listening")) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new ProxyStartError(`egress proxy of ${slot.key} did not start within 20 s`);
}

/** What one createSlot call made, by id. Cleanup after a failure removes exactly this and nothing else. */
interface Made {
  containers: string[];
  networks: string[];
  volumes: string[];
}

async function startProxy(slot: Slot, image: string, allow: string[], labels: Record<string, string>, made: Made, dk: Dk): Promise<void> {
  const proxy = await createContainer({
    name: slot.proxy.name, image, labels, network: slot.network, networkAlias: "proxy", bin: dk.bin, quickMs: dk.quickMs,
    env: { ALLOW: allow.join(","), PORT: String(PROXY_PORT) }, user: String(RUNNER_UID),
    limits: { memory: "256m", pids: 128, cpus: 0.5 }, entrypoint: "node", command: ["/opt/kiln/egress-proxy.ts"],
  });
  made.containers.push(proxy.id ?? slot.proxy.name);
  await connectNetwork(slot.proxy, slot.egressNetwork);
  await startContainer(slot.proxy);
  await waitProxy(slot);
}

async function startRunner(slot: Slot, image: string, mirror: string, opts: SlotOptions, labels: Record<string, string>, made: Made, extraEnv: Record<string, string>): Promise<void> {
  const runner = await createContainer({
    name: slot.runner.name, image, labels, network: slot.network, bin: opts.bin, quickMs: opts.quickMs,
    env: { ...opts.env, ...proxyEnv(opts.noProxy), ...extraEnv },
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

/** Where docker is and how long a quick call may take. */
type Dk = { bin?: string; quickMs?: number };

async function exists(kind: "container" | "volume" | "network", ref: string, dk: Dk): Promise<boolean> {
  return (await runDockerChecked([kind, "inspect", "--format", "{{.Name}}", ref], { bin: dk.bin, timeoutMs: quickLimit(dk) })).exitCode === 0;
}

/** Create the claim network. If that fails because the name is taken, say whose it is and touch nothing. */
async function claim(slot: Slot, args: string[], dk: Dk): Promise<string> {
  try {
    return await docker(["network", "create", ...args, slot.network], { bin: dk.bin, timeoutMs: quickLimit(dk) });
  } catch (e) {
    if (e instanceof DockerTimeoutError) throw e;
    const r = await runDockerChecked(["network", "inspect", "--format", '{{index .Labels "kiln.slot"}}', slot.network], { bin: dk.bin, timeoutMs: quickLimit(dk) });
    if (r.exitCode !== 0) throw e;
    if (r.stdout.toString().trim() === slot.key) throw new SlotExistsError(slot.key);
    throw new SlotNameConflictError(`network ${slot.network}`);
  }
}

async function removeMade(made: Made, dk: Dk): Promise<boolean> {
  let ok = true;
  const rm = async (args: string[]): Promise<void> => { await docker(args, { bin: dk.bin, timeoutMs: quickLimit(dk) }).catch(() => { ok = false; }); };
  for (const id of made.containers) await rm(["rm", "-f", "--volumes", id]);
  for (const id of made.networks) await rm(["network", "rm", id]);
  for (const v of made.volumes) await rm(["volume", "rm", "--force", v]);
  return ok;
}

/** Every part must still exist and both containers must run. A destroy from another process can take parts away. */
async function verifyParts(made: Made, dk: Dk): Promise<void> {
  const state = async (id: string): Promise<string> => (await runDockerChecked(["inspect", "--format", "{{.State.Running}}", id], { bin: dk.bin, timeoutMs: quickLimit(dk) })).stdout.toString().trim();
  for (const id of made.containers) if ((await state(id)) !== "true") throw new Error(`container ${id} is gone or stopped`);
  for (const id of made.networks) if (!(await exists("network", id, dk))) throw new Error(`network ${id} is gone`);
  for (const v of made.volumes) if (!(await exists("volume", v, dk))) throw new Error(`volume ${v} is gone`);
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

/** Ports, aliases and DATABASE_URL pieces of the options, validated before docker is called. */
function planSlot(opts: SlotOptions): { ports: Record<string, number>; graderPorts: Record<string, number>; noProxy: string[] } {
  const hasPorts = opts.ports !== undefined;
  if (hasPorts !== (opts.slotIndex !== undefined)) throw new InvalidSpecError("ports and slotIndex go together");
  const ports = hasPorts ? slotPorts(opts.ports ?? {}, opts.slotIndex ?? 0, RUNNER_LANE) : {};
  const graderPorts = hasPorts ? slotPorts(opts.ports ?? {}, opts.slotIndex ?? 0, GRADER_LANE) : {};
  const noProxy = [...(opts.noProxy ?? []), ...(opts.database ? [DB_ALIAS] : []), ...(hasPorts ? [APP_ALIAS] : [])];
  for (const n of noProxy) {
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(n)) throw new InvalidSpecError(`noProxy entry must be a host name: ${JSON.stringify(n)}`);
  }
  return { ports, graderPorts, noProxy: [...new Set(noProxy)] };
}

async function createLocked(opts: SlotOptions): Promise<Slot> {
  validateEnv(opts.env);
  checkLimits({ ...DEFAULT_LIMITS, ...opts.limits });
  const plan = planSlot(opts);
  const allow = normalizeAllowlist(opts.allowlist);
  const mirror = await bareRepoDir(opts.mirrorPath);
  const base = openSlot(opts.projectId, opts.slotId, { bin: opts.bin, quickMs: opts.quickMs, env: opts.env, labels: opts.labels });
  const slot: Slot = { ...base, ports: plan.ports, graderPorts: plan.graderPorts };
  const image = opts.image ?? (await ensureRunnerImage({ bin: opts.bin, quickMs: opts.quickMs, labels: opts.labels }));
  const lab = (role: string): Record<string, string> => ({ ...slot.labels, "kiln.role": role });
  const labelArgs = (role: string): string[] => Object.entries(lab(role)).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const made: Made = { containers: [], networks: [], volumes: [] };
  const dk: Dk = { bin: opts.bin, quickMs: opts.quickMs };
  made.networks.push(await claim(slot, ["--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", ...labelArgs("net")], dk));
  let runnerDatabaseUrl: string | undefined;
  try {
    const names: Array<readonly ["container" | "volume" | "network", string]> = [["container", slot.proxy.name], ["container", slot.runner.name], ["volume", slot.workVolume], ["network", slot.egressNetwork]];
    if (opts.database) names.push(["container", slot.db.name], ["volume", dbNames(slot.key).volume]);
    for (const [kind, name] of names) {
      if (await exists(kind, name, dk)) throw new SlotNameConflictError(`${kind} ${name}`);
    }
    made.networks.push(await docker(["network", "create", ...labelArgs("out"), slot.egressNetwork], { bin: dk.bin, timeoutMs: quickLimit(dk) }));
    await docker(["volume", "create", ...labelArgs("work"), slot.workVolume], { bin: dk.bin, timeoutMs: quickLimit(dk) });
    made.volumes.push(slot.workVolume);
    await startProxy(slot, image, allow, lab("proxy"), made, dk);
    if (opts.database) {
      await startDb(slot, lab("db"), made, opts.bin, opts.dbImageForTests);
      runnerDatabaseUrl = (await createRunDatabase(slot, { name: RUNNER_DB })).url;
    }
    const extra: Record<string, string> = { ...(runnerDatabaseUrl ? { DATABASE_URL: runnerDatabaseUrl } : {}) };
    if (plan.ports["app"] !== undefined) extra["PORT"] = String(plan.ports["app"]);
    await startRunner(slot, image, mirror, { ...opts, noProxy: plan.noProxy }, lab("runner"), made, extra);
    await verifyParts(made, dk);
  } catch (e) {
    let cleaned = await removeMade(made, dk);
    // A create that timed out may have made its resource without us hearing of it: it is in no list of ours, but it has our labels.
    if (e instanceof DockerTimeoutError) cleaned = (await destroyLocked(slot.projectId, slot.slotId, dk).then(() => true, () => false)) && cleaned;
    if (e instanceof SlotNameConflictError) throw e;
    throw new SlotCreateError(`creating slot ${slot.key} failed: ${e instanceof Error ? e.message : String(e)}`, !cleaned);
  }
  return { ...slot, runnerDatabaseUrl };
}

async function ids(args: string[], dk: Dk): Promise<string[]> {
  return (await docker(args, { bin: dk.bin, timeoutMs: quickLimit(dk) })).split("\n").filter(Boolean);
}

function labelFilter(key: string): string[] {
  return ["--filter", `label=kiln.slot=${key}`];
}

/**
 * Remove every container, network and volume labelled for the slot, by id. Safe to call twice or for a
 * slot that never existed. Things that only share the slot's name, without its labels, are not touched.
 * Serialized with createSlot for the same slot.
 */
export async function destroySlot(projectId: string, slotId: string, opts: Dk = {}): Promise<void> {
  check({ projectId, slotId });
  await withKeyLock(`${projectId}.${slotId}`, () => destroyLocked(projectId, slotId, opts));
}

async function destroyLocked(projectId: string, slotId: string, opts: Dk): Promise<void> {
  const key = `${projectId}.${slotId}`;
  const f = labelFilter(key);
  const o = { bin: opts.bin, timeoutMs: quickLimit(opts) };
  const attempt = async (args: string[]): Promise<void> => { await docker(args, o).catch(() => {}); };
  for (const id of await ids(["ps", "-aq", ...f], opts)) await attempt(["rm", "-f", "--volumes", id]);
  for (const id of await ids(["network", "ls", "-q", ...f], opts)) await attempt(["network", "rm", id]);
  for (const name of await ids(["volume", "ls", "-q", ...f], opts)) await attempt(["volume", "rm", "--force", name]);
  const left = [
    ...(await ids(["ps", "-aq", ...f], opts)).map((i) => `container ${i}`),
    ...(await ids(["network", "ls", "-q", ...f], opts)).map((i) => `network ${i}`),
    ...(await ids(["volume", "ls", "-q", ...f], opts)).map((i) => `volume ${i}`),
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
export async function listSlots(opts: { bin?: string; quickMs?: number; labels?: Readonly<Record<string, string>> } = {}): Promise<SlotInfo[]> {
  const extra = Object.entries(opts.labels ?? {}).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]);
  const f = ["--filter", "label=kiln.slot", ...extra];
  const rows = async (args: string[]): Promise<string[][]> => (await ids(args, opts)).map((l) => l.split("\t"));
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

export async function findSlot(projectId: string, slotId: string, opts: Dk = {}): Promise<SlotInfo | undefined> {
  check({ projectId, slotId });
  return (await listSlots(opts)).find((s) => s.projectId === projectId && s.slotId === slotId);
}
