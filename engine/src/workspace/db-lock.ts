import { spawn } from "node:child_process";
import { dockerEnv } from "./docker-cli.ts";
import { DbError } from "./errors.ts";
import type { ContainerHandle } from "./container.ts";

/** Advisory lock id (the bytes of "kiln") shared by every process that creates or drops databases of one slot's cluster. */
export const DB_LOCK_KEY = 0x6b696c6e;
/**
 * What this lock does not prove (L113). It excludes other holders only while its psql session lives. If the
 * session ends after the lock was taken (the DB container restarts, docker or psql is killed), the loss is
 * not detected: the create or drop in progress goes on without the lock. Another process can then enter, and
 * the worst result is DB_FAILED ("role already exists") for one of them, as before this lock existed.
 */
export const DB_LOCK_NOT_PROVED = "the lock is not watched after it was taken: if its session ends during a create or drop, the loss is not detected and the call goes on without the lock";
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
    child.stdin.write(`SELECT pg_advisory_lock(${DB_LOCK_KEY});\n\\echo ${LOCKED}\n`);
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
