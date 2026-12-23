import { runDocker } from "../../src/workspace/docker-cli.ts";
import type { ContainerHandle } from "../../src/workspace/index.ts";

/**
 * Wait until a probe says yes, where "yes" is the exit code 0 of a command and never the presence of output text:
 * `pg_isready` prints "rejecting connections" with exit 1 while postgres starts (issue #122). The wait is bounded and
 * throws when it ends, so a database that never comes up fails the test with a reason instead of the next statement.
 */
export async function waitForExitZero(what: string, probe: () => Promise<number>, opts: { tries?: number; delayMs?: number } = {}): Promise<number> {
  const tries = opts.tries ?? 60;
  const delayMs = opts.delayMs ?? 500;
  for (let i = 1; i <= tries; i++) {
    const code = await probe().catch(() => 1);
    if (code === 0) return i;
    if (i < tries) await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`${what} did not answer with exit 0 in ${tries} tries of ${delayMs} ms`);
}

/** A probe that takes longer than this counts as not ready. The caller passes it to `psqlProbe`; it has no default. */
export const PSQL_PROBE_TIMEOUT_MS = 10_000;

/**
 * Exit code of `psql -c "SELECT 1"` in the DB container, over the unix socket like every other psql of the engine (db.ts `sql`).
 * It goes through `runDocker`, never `execInContainer`: on a timeout `execInContainer` kills every process of the container and
 * starts it again (exec.ts), which would kill postgres in the middle of the wait. A slow probe here only counts as not ready:
 * `runDocker` kills the client on a timeout, so its exit code is null and `?? 1` is what makes it 1.
 */
export function psqlProbe(db: ContainerHandle, timeoutMs: number): () => Promise<number> {
  return async () => {
    const r = await runDocker(["exec", db.name, "psql", "-X", "-At", "-U", "postgres", "-d", "postgres", "-c", "SELECT 1"], { bin: db.bin, timeoutMs });
    return r.exitCode ?? 1;
  };
}
