import { observeDockerCalls } from "../../src/workspace/docker-cli.ts";
import type { DockerCallRecord } from "../../src/workspace/docker-cli.ts";

// Evidence for a red docker test (#98: "docker start did not answer within 30000 ms" on a shared runner): every docker client call over
// SLOW_MS is named on stderr with its command and duration, and when the test process ends one line per verb says what a normal call
// took (count, median, p95, max). Only the test setup switches this on; production never calls `observeDockerCalls`.
export const SLOW_MS = 5_000;

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

export function summarise(calls: readonly DockerCallRecord[]): string[] {
  const byVerb = new Map<string, number[]>();
  for (const c of calls) {
    const verb = c.call.split(" ").slice(0, c.call.startsWith("network ") || c.call.startsWith("volume ") ? 2 : 1).join(" ");
    byVerb.set(verb, [...(byVerb.get(verb) ?? []), c.ms]);
  }
  return [...byVerb].sort(([a], [b]) => (a < b ? -1 : 1)).map(([verb, ms]) => {
    const s = [...ms].sort((a, b) => a - b);
    const at = (q: number): number => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
    return `[docker-calls] ${verb}: n=${s.length} median=${seconds(at(0.5))} p95=${seconds(at(0.95))} max=${seconds(s[s.length - 1]!)}`;
  });
}

const all: DockerCallRecord[] = [];
let exitHook = false;
/** Idempotent over the process: one observer, one list, one summary at exit. `write` is injected by the tests of this file; the default is stderr. */
export function watchDockerCalls(write: (line: string) => void = (l) => void process.stderr.write(`${l}\n`), slowMs: number = SLOW_MS): { calls: DockerCallRecord[]; stop: () => void } {
  observeDockerCalls((c) => {
    all.push(c);
    if (c.ms >= slowMs || c.timedOut) write(`[docker-slow] ${c.call} took ${seconds(c.ms)}${c.timedOut ? " (the client was killed at its limit)" : ""}`);
  });
  if (!exitHook) { exitHook = true; process.once("exit", () => { for (const l of summarise(all)) process.stderr.write(`${l}\n`); }); }
  return { calls: all, stop: () => observeDockerCalls(undefined) };
}
