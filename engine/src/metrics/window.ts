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

/** Offset of the zone from UTC at an instant, in ms (positive east of Greenwich). */
function offsetMs(tz: string, ms: number): number {
  const p = parts(tz, ms);
  const wall = Date.UTC(p["year"]!, p["month"]! - 1, p["day"]!, p["hour"]!, p["minute"]!, p["second"]!);
  return wall - Math.floor(ms / 1000) * 1000;
}

/** The instant at which the calendar day y-m-d starts in the zone (daylight saving shifts included). */
function localMidnight({ y, m, d }: Ymd, tz: string): Date {
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetMs(tz, wall);
  t = wall - offsetMs(tz, t);
  return new Date(t);
}

/** The calendar day `date` in `tz`: from its midnight to the next midnight (23 or 25 hours on a daylight saving change). */
export function dayWindow(date: string, tz: string): Window {
  assertTimeZone(tz);
  const { y, m, d } = parseDate(date);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return { from: localMidnight({ y, m, d }, tz), to: localMidnight({ y: next.getUTCFullYear(), m: next.getUTCMonth() + 1, d: next.getUTCDate() }, tz), tz };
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
