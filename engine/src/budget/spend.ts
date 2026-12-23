import type { SpendRun } from "../store/index.ts";

/** Event types the budget reads. `run.cost` is the only record of money spent (one source, no second counter). */
export const COST_EVENT = "run.cost";
/** Written in the same transaction as the run: the most the run may spend. */
export const RESERVED_EVENT = "run.reserved";

function usdOf(payload: unknown): number | undefined {
  const usd = (payload as { usd?: unknown } | null)?.usd;
  return typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined;
}

/**
 * What one run counts for. A run that reported a cost counts what it reported. Any other run (still running, crashed,
 * killed, a cost event that is not a valid number) counts its reserved maximum, and a run with no reservation record
 * counts `fallbackUsd`. Never 0, because 0 would let a crash hide spending.
 */
export function runUsd(run: SpendRun, fallbackUsd: number): number {
  const costs = run.events.filter((e) => e.type === COST_EVENT).map((e) => usdOf(e.payload));
  const valid = costs.filter((c): c is number => c !== undefined);
  if (valid.length > 0) return valid.reduce((a, b) => a + b, 0);
  const reserved = run.events.filter((e) => e.type === RESERVED_EVENT).map((e) => usdOf(e.payload)).at(-1);
  return reserved ?? fallbackUsd;
}

/** Spent plus reserved over a scope. A stray cost event (no run) that is not a valid number is ignored: it carries no amount. */
export function committedUsd(rows: { runs: SpendRun[]; strayCosts: unknown[] }, fallbackUsd: number): number {
  const stray = rows.strayCosts.map(usdOf).reduce<number>((a, b) => a + (b ?? 0), 0);
  return rows.runs.reduce((sum, r) => sum + runUsd(r, fallbackUsd), stray);
}
