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
