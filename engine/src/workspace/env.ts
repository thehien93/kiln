import { closeSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidSpecError } from "./errors.ts";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MIN_SECRET = 4;

/** Path the docker client opens for --env-file: its fd 3 (see openEnvFd). */
export const ENV_FILE_FD_PATH = "/dev/fd/3";

/** Reject names and values that docker's line-based env-file format cannot carry. */
export function validateEnv(env: Readonly<Record<string, string>>): void {
  for (const [k, v] of Object.entries(env)) {
    if (!NAME.test(k)) throw new InvalidSpecError(`env name is not valid: ${JSON.stringify(k)}`);
    if (typeof v !== "string" || /[\n\r\0]/.test(v)) throw new InvalidSpecError(`env value of ${k} must be a string without newline or NUL`);
  }
}

/**
 * Give the docker client its env as an already-deleted file on its fd 3 (--env-file /dev/fd/3), and
 * return that fd for the caller to close after the command. Nothing is in the arguments, and no file
 * has a name: it is created 0600 in a private directory, written, and unlinked in one synchronous run
 * (no await, so only a signal inside those few system calls could leave a file behind), and the
 * content is freed when the fds close, also if the engine is SIGKILLed. Undefined for an empty env.
 * Why not `-e NAME` with the value in the client's own env: PATH, HOME, DOCKER_*, HTTPS_PROXY are read
 * by the docker client itself, so slot env and client env would collide. Why not a pipe: Node makes a
 * socketpair for stdio, and Linux cannot open /dev/fd/N of a socket. It is opened read-write because the client reopens it through the same open file description on macOS, and the position 0 matters there too:
 * where reopening /dev/fd/N shares the file offset.
 */
export function openEnvFd(env: Readonly<Record<string, string>>): number | undefined {
  validateEnv(env);
  const entries = Object.entries(env);
  if (entries.length === 0) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "kiln-env-"));
  const file = join(dir, "env");
  try {
    const fd = openSync(file, "wx+", 0o600);
    try {
      writeSync(fd, entries.map(([k, v]) => `${k}=${v}\n`).join(""), 0);
      return fd;
    } catch (e) {
      closeSync(fd);
      throw e;
    } finally {
      unlinkSync(file);
    }
  } finally {
    rmdirSync(dir);
  }
}

/** Values to scrub from error text. Very short values are skipped: replacing them would mangle every message. */
export function secretsOf(env: Readonly<Record<string, string>>): string[] {
  return Object.values(env).filter((v) => v.length >= MIN_SECRET);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}
