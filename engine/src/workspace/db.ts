import { randomBytes } from "node:crypto";
import { createContainer, startContainer } from "./container.ts";
import type { ContainerHandle } from "./container.ts";
import { docker, runDocker } from "./docker-cli.ts";
import { redact } from "./env.ts";
import { DbError, InvalidSpecError } from "./errors.ts";
import type { Slot } from "./slot.ts";

/** postgres 17 on alpine, by tag and digest of the multi-arch index, so every machine runs the same bytes. */
export const DB_IMAGE = "postgres:17-alpine@sha256:af0fdbc877fc571fd90e131fc083cd84b6ab35e2123a34192592c016cffb8428";
/** Name of the DB service on the slot network. */
export const DB_ALIAS = "db";
export const DB_PORT = 5432;
/** The clean database every run database is copied from. Nobody can connect to it. */
export const TEMPLATE_DB = "kiln_template";
/** The database the runner works in; created with the slot. */
export const RUNNER_DB = "runner";

const PG_UID = 70;
const DB_NAME = /^[a-z][a-z0-9_]{0,40}$/;
const READY_TIMEOUT_MS = 60_000;

export interface RunDatabase {
  name: string;
  /** Role that owns the database and is the only one allowed to connect to it. */
  user: string;
  /** postgres://user:password@db:5432/name, reachable from every container on the slot network. */
  url: string;
  /** Drop the database and its role. Safe to call twice. */
  drop: () => Promise<void>;
}

/** What createSlot made for the DB, by id, so a failed create removes exactly that. */
export interface DbMade {
  containers: string[];
  volumes: string[];
}

export function dbNames(key: string): { container: string; volume: string } {
  return { container: `kiln.${key}.db`, volume: `kiln.${key}.dbdata` };
}

async function sql(c: ContainerHandle, text: string, secrets: readonly string[] = []): Promise<void> {
  const r = await runDocker(["exec", "-i", c.name, "psql", "-X", "-q", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-f", "-"], { bin: c.bin, stdin: text, timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new DbError(`psql failed (exit ${r.exitCode}): ${redact(r.stderr.toString("utf8").trim(), secrets).slice(0, 1024)}`);
}

async function waitReady(c: ContainerHandle): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const r = await runDocker(["exec", c.name, "pg_isready", "-h", "127.0.0.1", "-p", String(DB_PORT), "-U", "postgres"], { bin: c.bin, timeoutMs: 5_000 }).catch(() => undefined);
    if (r?.exitCode === 0) return;
    await new Promise((res) => setTimeout(res, 200));
  }
  throw new DbError(`database ${c.name} did not become ready within ${READY_TIMEOUT_MS / 1000} s`);
}

/**
 * Create the DB service of a slot: a named volume, a postgres container on the slot network with the alias
 * `db` (no egress network), and the clean template database. The superuser has a random password nobody
 * keeps; the engine reaches it through the unix socket inside the container, and every other client uses
 * the per-database role of createRunDatabase.
 */
export async function startDb(slot: Slot, labels: Record<string, string>, made: DbMade, bin?: string, image: string = DB_IMAGE): Promise<void> {
  const volume = dbNames(slot.key).volume;
  const labelArgs = Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  await docker(["volume", "create", ...labelArgs, volume], { bin });
  made.volumes.push(volume);
  const c = await createContainer({
    name: slot.db.name, image, labels, network: slot.network, networkAlias: DB_ALIAS, bin,
    env: { POSTGRES_PASSWORD: randomBytes(24).toString("hex") },
    user: `${PG_UID}:${PG_UID}`, limits: { memory: "1g", pids: 256, cpus: 1 },
    mounts: [{ type: "volume", source: volume, target: "/var/lib/postgresql/data" }],
    tmpfs: [{ target: "/var/run/postgresql", sizeMb: 8, uid: PG_UID }, { target: "/tmp", sizeMb: 64, uid: PG_UID }],
  });
  made.containers.push(c.id ?? slot.db.name);
  await startContainer(slot.db);
  await waitReady(slot.db);
  await sql(slot.db, `CREATE DATABASE ${TEMPLATE_DB};\nALTER DATABASE ${TEMPLATE_DB} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false;\nREVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;\n`);
}

async function assertRunning(slot: Slot): Promise<void> {
  const r = await runDocker(["inspect", "--format", "{{.State.Running}}", slot.db.name], { bin: slot.db.bin });
  if (r.exitCode !== 0 || r.stdout.toString().trim() !== "true") throw new InvalidSpecError(`slot ${slot.key} has no running database; create it with createSlot({ database: true })`);
}

/**
 * Create one fresh database for one grading run, copied from the clean template, with its own role.
 * Only that role can connect to it (CONNECT is revoked from PUBLIC), so the runner, whose DATABASE_URL
 * names another role, cannot read or change the graded app's data, nor the template. Returns the
 * DATABASE_URL to give the app; call `drop()` when the run is over (it also runs when the slot is destroyed,
 * because the whole DB container and its volume go with it).
 */
export async function createRunDatabase(slot: Slot, opts: { name?: string } = {}): Promise<RunDatabase> {
  const name = opts.name ?? `run_${randomBytes(6).toString("hex")}`;
  if (!DB_NAME.test(name) || name === TEMPLATE_DB) throw new InvalidSpecError(`database name must match ${DB_NAME} and not be the template: ${JSON.stringify(name)}`);
  await assertRunning(slot);
  const user = `u_${name}`;
  const password = randomBytes(18).toString("hex");
  // The role is the claim: creating it is atomic, and a name that is taken fails here before anything is changed.
  // From then on cleanup removes only what this call made.
  await sql(slot.db, `CREATE ROLE "${user}" LOGIN PASSWORD '${password}';\n`, [password]);
  await sql(slot.db, `CREATE DATABASE "${name}" TEMPLATE ${TEMPLATE_DB} OWNER "${user}";\nREVOKE ALL ON DATABASE "${name}" FROM PUBLIC;\n`, [password]).catch(async (e: unknown) => {
    await dropRunDatabase(slot, name).catch(() => {});
    throw e;
  });
  return { name, user, url: `postgres://${user}:${password}@${DB_ALIAS}:${DB_PORT}/${name}`, drop: () => dropRunDatabase(slot, name) };
}

/** Drop a run database and its role, ending any connection to it. Idempotent. */
export async function dropRunDatabase(slot: Slot, name: string): Promise<void> {
  if (!DB_NAME.test(name) || name === TEMPLATE_DB) throw new InvalidSpecError(`database name must match ${DB_NAME} and not be the template: ${JSON.stringify(name)}`);
  await sql(slot.db, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE);\nDROP ROLE IF EXISTS "u_${name}";\n`);
}
