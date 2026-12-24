/** What the wait for a healthy app needs from the outside. Tests give fakes; production gives docker. */
export type HealthProbe = {
  /** One run of `healthcheck` inside the app container: true when it exited 0. A hang is the caller's timeout, which returns false. */
  check: () => Promise<boolean>;
  /** Whether the app container is still running: `start` is the container's top-level process, and when it ends there is nothing to check. */
  running: () => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

export type HealthResult =
  | { state: "healthy"; checks: number }
  | { state: "ended"; checks: number }
  | { state: "timed_out"; checks: number };

export const HEALTH_POLL_MS = 500;

/**
 * Spec 7.4 step 5, the app: `healthcheck` runs only after `start`, and the wait is a condition with a deadline, never a
 * fixed sleep (L10). Each round first asks whether the container still runs: a `start` that ended (a crash, a daemon that
 * forked and left) is `ended` at once, without waiting for the deadline. A passing check ends the wait; so does the
 * deadline. `deadlineMs` is checked after a failed check, so the last check always has its turn: a healthcheck that passes
 * on the first try after a long start is never lost to the clock.
 */
export async function waitHealthy(p: HealthProbe, deadlineMs: number): Promise<HealthResult> {
  const end = p.now() + deadlineMs;
  let checks = 0;
  for (;;) {
    if (!(await p.running())) return { state: "ended", checks };
    checks++;
    if (await p.check()) return { state: "healthy", checks };
    if (p.now() >= end) return { state: "timed_out", checks };
    await p.sleep(HEALTH_POLL_MS);
  }
}
