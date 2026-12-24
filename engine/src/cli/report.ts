import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { assertTimeZone, buildReport, dayWindow, loadWindow, openReadOnly, parseDate } from "../metrics/index.ts";
import { DEFAULT_TZ, homeFor, usageError } from "./status.ts";
import type { ReadContext } from "./status.ts";

/** `kiln report --date YYYY-MM-DD`: deterministic markdown on stdout, from a read-only view of the database. */
export function reportCommand(args: string[], io: Io, ctx: ReadContext, defaultHome: string): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { date: { type: "string" }, home: { type: "string" }, tz: { type: "string" } } });
  if (positionals.length > 0 || values.date === undefined) {
    io.stderr("kiln report: expected --date YYYY-MM-DD [--tz <zone>] [--home <dir>]\n");
    return 2;
  }
  const tz = values.tz ?? DEFAULT_TZ;
  const bad = usageError(() => { assertTimeZone(tz); parseDate(values.date!); });
  if (bad !== undefined) {
    io.stderr(`kiln report: ${bad}\n`);
    return 2;
  }
  const db = openReadOnly(join(homeFor(values.home, ctx, defaultHome), "kiln.sqlite"));
  try {
    io.stdout(buildReport(loadWindow(db, dayWindow(values.date, tz)), values.date, tz));
  } finally {
    db.close();
  }
  return 0;
}
