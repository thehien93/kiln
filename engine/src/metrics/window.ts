import { localMidnight } from "../budget/window.ts";
/** A half-open time window [from, to) and the zone its calendar day was cut in. */
export type Window = { from: Date; to: Date; tz: string };

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function assertTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new RangeError(`unknown time zone ${JSON.stringify(tz.slice(0, 64))}: use an IANA name such as UTC or Asia/Ho_Chi_Minh`);
  }
}

type Ymd = { y: number; m: number; d: number };

export function parseDate(date: string): Ymd {
  const m = DATE.exec(date);
  if (m === null) throw new RangeError(`date must be YYYY-MM-DD, got ${JSON.stringify(date.slice(0, 32))}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const back = new Date(Date.UTC(y, mo - 1, d));
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) throw new RangeError(`${date} is not a calendar date`);
  return { y, m: mo, d };
}

function parts(tz: string, ms: number): Record<string, number> {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/**
 * The calendar day `date` in `tz`: from its first instant to the first instant of the next day (23 or 25 hours on a daylight
 * saving change). The instants come from `localMidnight` of the budget module, so the report and the daily budget cut the
 * day in one place, including a zone whose clocks skip midnight (the day then starts at the jump).
 */
export function dayWindow(date: string, tz: string): Window {
  assertTimeZone(tz);
  const { y, m, d } = parseDate(date);
  return { from: localMidnight(tz, y, m, d), to: localMidnight(tz, y, m, d + 1), tz };
}

/** The calendar date of an instant in the zone, as YYYY-MM-DD. */
export function dateOf(at: Date, tz: string): string {
  assertTimeZone(tz);
  const p = parts(tz, at.getTime());
  return `${String(p["year"]).padStart(4, "0")}-${String(p["month"]).padStart(2, "0")}-${String(p["day"]).padStart(2, "0")}`;
}

export function inWindow(at: Date, w: Window): boolean {
  return at.getTime() >= w.from.getTime() && at.getTime() < w.to.getTime();
}
