import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Dossier } from "./dossier.ts";

export type Weight = { path: string; entries: number; bytes: number };
const MAX_VISITED = 200_000;

function weigh(dir: string, budget: { left: number }): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  for (const name of readdirSync(dir)) {
    if (budget.left-- <= 0) return { entries, bytes };
    const st = lstatSync(join(dir, name));
    entries++;
    if (st.isDirectory()) {
      const sub = weigh(join(dir, name), budget);
      entries += sub.entries;
      bytes += sub.bytes;
    } else bytes += st.size;
  }
  return { entries, bytes };
}

/**
 * The folders of `evidence/` (one per run) with their number of paths and bytes, the heaviest first: what a person looks at when the
 * dossier is over the bound of a snapshot and old evidence has to go. Only evidence is listed: the contract, the handoffs and the
 * journal are not for removing. The walk is itself bounded.
 */
export function heaviestEvidence(d: Dossier, limit = 5): Weight[] {
  const budget = { left: MAX_VISITED };
  let names: string[];
  try {
    names = readdirSync(join(d.root, "evidence"));
  } catch {
    return [];
  }
  return names
    .map((n) => ({ path: `evidence/${n}`, ...weigh(join(d.root, "evidence", n), budget) }))
    .sort((a, b) => b.entries - a.entries || b.bytes - a.bytes)
    .slice(0, limit);
}
