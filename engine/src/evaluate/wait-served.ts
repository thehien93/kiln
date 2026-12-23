import { runDocker } from "../workspace/docker-cli.ts";

type Run = typeof runDocker;

/**
 * Waits until every url answers from inside a container. Test support. The probe only reads: it is one `docker exec` of a
 * short-lived `node -e`, and a slow call kills nothing but that one docker client. It never restarts or kills the target
 * (`execInContainer` does after its own timeout, which on a slow machine turns the probe into the fault it waits out; L126).
 * The deadline only stops a broken fixture.
 */
export async function waitServed(container: string, urls: readonly string[], o: { deadlineMs?: number; run?: Run } = {}): Promise<void> {
  const run = o.run ?? runDocker;
  const code = "const u = process.argv.slice(1); Promise.all(u.map((x) => fetch(x).then((r) => r.status))).then(() => process.exit(0), () => process.exit(1));";
  const stop = Date.now() + (o.deadlineMs ?? 120_000);
  for (;;) {
    const r = await run(["exec", container, "node", "-e", code, ...urls], { timeoutMs: 20_000 }).catch(() => undefined);
    if (r !== undefined && r.exitCode === 0) return;
    if (Date.now() >= stop) throw new Error(`the servers never answered: ${urls.join(", ")}`);
  }
}
