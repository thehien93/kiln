import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { assertTimeZone, buildSnapshot, dateOf, dayWindow, loadStatus, openReadOnly, renderStatus } from "../metrics/index.ts";
import { budgetLines } from "./status-budget.ts";
import { engineLines } from "./status-engine.ts";
import { noticeLines } from "./status-notices.ts";
import { listSwitches } from "../run/switches.ts";

export type ReadContext = { env: Readonly<Record<string, string | undefined>>; clock: () => Date };

export const DEFAULT_TZ = "UTC";

/** The message of a RangeError that `check` throws for a bad option value, or undefined. Other errors propagate. */
export function usageError(check: () => void): string | undefined {
  try {
    check();
    return undefined;
  } catch (e) {
    if (e instanceof RangeError) return e.message;
    throw e;
  }
}

export function homeFor(flag: string | undefined, ctx: ReadContext, fallback: string): string {
  return flag ?? ctx.env["KILN_HOME"] ?? fallback;
}

/** `kiln status`: reads the database without writing, so it works while the engine holds it. */
export function statusCommand(args: string[], io: Io, ctx: ReadContext, defaultHome: string): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { home: { type: "string" }, tz: { type: "string" } } });
  if (positionals.length > 0) {
    io.stderr(`kiln status: unexpected argument ${JSON.stringify(positionals[0]!.slice(0, 40))}\n`);
    return 2;
  }
  const tz = values.tz ?? DEFAULT_TZ;
  const bad = usageError(() => { assertTimeZone(tz); });
  if (bad !== undefined) {
    io.stderr(`kiln status: ${bad}\n`);
    return 2;
  }
  const home = homeFor(values.home, ctx, defaultHome);
  const db = openReadOnly(join(home, "kiln.sqlite"));
  try {
    const now = ctx.clock();
    const text = renderStatus(buildSnapshot(loadStatus(db, dayWindow(dateOf(now, tz), tz)), listSwitches(home), now, tz), now);
    io.stdout(`${text.trimEnd()}\n${budgetLines(db, home, now).join("\n")}${noticeLines(db).map((l) => `\n${l}`).join("")}\n${engineLines(db).join("\n")}\n`);
  } finally {
    db.close();
  }
  return 0;
}
