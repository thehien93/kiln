import { runDocker } from "../../src/workspace/docker-cli.ts";
import type { ContainerHandle } from "../../src/workspace/index.ts";

/**
 * Read-only question to the DB container: the trimmed output of `psql -c <sql>`, or undefined when the exit code is not 0 or the
 * call ran out of time. It goes through `runDocker`, never `execInContainer`: on a timeout `execInContainer` kills every process of
 * the container and starts it again (exec.ts), which would drop the advisory lock a test is holding. Here a timeout only kills the
 * docker client and reports "no answer" (L126).
 */
export async function psqlRead(db: ContainerHandle, sql: string, timeoutMs: number): Promise<string | undefined> {
  const r = await runDocker(["exec", db.name, "psql", "-X", "-At", "-U", "postgres", "-d", "postgres", "-c", sql], { bin: db.bin, timeoutMs });
  if (r.exitCode !== 0 || r.timedOut) return undefined;
  return r.stdout.toString("utf8").trim();
}
