import type { ContainerHandle } from "../../src/workspace/index.ts";
import { runDocker } from "../../src/workspace/docker-cli.ts";

export interface ProbeResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/**
 * A read-only look into a container: plain `docker exec` through `runDocker`. On a timeout `runDocker` kills only the
 * docker client and this throws. It never uses `execInContainer`, because on a timeout that helper kills every process
 * of the container and starts it again (exec.ts), so a slow probe would change the thing it is probing (L126).
 */
export async function probe(c: ContainerHandle, args: readonly string[], timeoutMs = 60_000): Promise<ProbeResult> {
  const r = await runDocker(["exec", c.name, ...args], { bin: c.bin, timeoutMs, secrets: c.secrets });
  if (r.timedOut) throw new Error(`probe ${args[0] ?? ""} in ${c.name} did not answer within ${timeoutMs} ms`);
  return { stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), exitCode: r.exitCode };
}
