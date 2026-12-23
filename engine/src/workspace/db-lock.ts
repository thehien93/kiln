import { spawn } from "node:child_process";
import { dockerEnv } from "./docker-cli.ts";
import { DbError } from "./errors.ts";
import type { ContainerHandle } from "./container.ts";

/** Advisory lock id (the bytes of "kiln") shared by every process that creates or drops databases of one slot's cluster. */
export const DB_LOCK_KEY = 0x6b696c6e;
/**
 * What this lock does not prove (L113), measured with a `docker restart` of the DB container (docker test in
 * slot-db.docker.test.ts). The lock lives only as long as its psql session. If the session ends after the lock
 * was taken (the container restarts, docker or psql is killed), nothing notices: a second holder takes the lock
 * while the first create or drop is still running, and the first one finishes without any error. Two creates can
 * then overlap; the worst result is DB_FAILED ("role already exists") for one of them, as before this lock existed.
 */
export const DB_LOCK_NOT_PROVED = "if the lock session ends after the lock was taken (for example a docker restart of the DB container), the loss is not detected: a second holder takes the lock while the first create or drop is still running, and the first finishes without an error";
const LOCKED = "KILN_DB_LOCKED";
const ACQUIRE_TIMEOUT_MS = 120_000;
const RELEASE_TIMEOUT_MS = 15_000;

export interface DbLock {
  /** End the psql session that holds the lock. Safe to call twice. */
  release: () => Promise<void>;
}

/**
 * Hold a Postgres advisory lock for as long as one psql session stays open, so creates and drops of one
 * slot's databases exclude each other across processes (the in-process queue of withKeyLock only covers
 * one process). Scope: one DB cluster, which belongs to one slot. The lock is session-level: it goes
 * away when `release` ends the session, when this process dies (docker exec loses its stdin) and when
 * the container stops, so a crash never leaves it held.
 */
export function holdDbLock(db: ContainerHandle, timeoutMs: number = ACQUIRE_TIMEOUT_MS): Promise<DbLock> {
  return new Promise((resolve, reject) => {
    const args = ["exec", "-i", db.name, "psql", "-X", "-q", "-A", "-t", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-f", "-"];
    const child = spawn(db.bin ?? "docker", args, { env: dockerEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let settled = false;
    let closed = false;
    const closing = new Promise<void>((done) => child.once("close", () => { closed = true; done(); }));
    const kill = (): void => { if (!closed) child.kill("SIGKILL"); };
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill();
      reject(new DbError(message));
    };
    const timer = setTimeout(() => fail(`could not take the database lock of ${db.name} within ${timeoutMs / 1000} s`), timeoutMs);
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      out = (out + chunk.toString("utf8")).slice(-256);
      if (!out.includes(LOCKED)) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        release: async () => {
          child.stdin.end();
          const t = setTimeout(kill, RELEASE_TIMEOUT_MS);
          await closing;
          clearTimeout(t);
        },
      });
    });
    child.stderr.on("data", (chunk: Buffer) => { err = (err + chunk.toString("utf8")).slice(0, 1024); });
    child.once("error", (e: NodeJS.ErrnoException) => fail(`cannot run docker: ${e.code ?? e.message}`));
    child.once("close", (code) => fail(`database lock session of ${db.name} ended before the lock was taken (exit ${code}): ${err.trim()}`));
    // lock_timeout makes the server give up at the same time as the client: killing the docker client does not stop psql in the
    // container, and without it a waiter that timed out here would still take the lock later.
    child.stdin.write(`SET lock_timeout = ${Math.max(1, Math.floor(timeoutMs))}; SELECT pg_advisory_lock(${DB_LOCK_KEY});\n\\echo ${LOCKED}\n`);
  });
}

/** Run `fn` while holding the database lock; the lock is released on success and on failure. */
export async function withDbLock<T>(db: ContainerHandle, fn: () => Promise<T>): Promise<T> {
  const lock = await holdDbLock(db);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
