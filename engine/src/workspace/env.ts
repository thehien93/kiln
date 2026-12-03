import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidSpecError } from "./errors.ts";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MIN_SECRET = 4;

/** Reject names and values that docker's line-based env-file format cannot carry. */
export function validateEnv(env: Readonly<Record<string, string>>): void {
  for (const [k, v] of Object.entries(env)) {
    if (!NAME.test(k)) throw new InvalidSpecError(`env name is not valid: ${JSON.stringify(k)}`);
    if (typeof v !== "string" || /[\n\r\0]/.test(v)) throw new InvalidSpecError(`env value of ${k} must be a string without newline or NUL`);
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

/**
 * Write env to a 0600 file in a private 0700 directory, run `fn(path)`, remove the directory.
 * The values never appear in the arguments of the docker process. With an empty env `fn` gets undefined.
 */
export async function withEnvFile<T>(env: Readonly<Record<string, string>>, fn: (file: string | undefined) => Promise<T>): Promise<T> {
  validateEnv(env);
  if (Object.keys(env).length === 0) return fn(undefined);
  const dir = await mkdtemp(join(tmpdir(), "kiln-env-"));
  try {
    const file = join(dir, "env");
    await writeFile(file, Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
