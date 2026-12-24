/** The budget day: the span from local midnight to the next local midnight in a named IANA time zone. */
export type DayWindow = { startIso: string; endIso: string };

type Parts = { y: number; m: number; d: number; h: number; mi: number; s: number };

function partsAt(zone: string, at: Date): Parts {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const get = (t: string): number => Number(fmt.formatToParts(at).find((p) => p.type === t)?.value);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Local time minus UTC, in ms, at the instant `at` (whole seconds). */
function offsetMs(zone: string, at: Date): number {
  const p = partsAt(zone, at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(at.getTime() / 1000) * 1000;
}

const HOUR = 3600_000;

function isMidnight(zone: string, at: Date, y: number, m: number, d: number): boolean {
  const p = partsAt(zone, at);
  return p.y === y && p.d === d && p.h === 0 && p.mi === 0 && p.s === 0 && p.m === m;
}

/**
 * The first instant of the local calendar date y-m-d (m and d may overflow: day 32 is the next month). The two offsets
 * that apply around that date give two candidate instants for local 00:00. Both valid (clocks go back over midnight):
 * the earlier. One valid: that one. None (clocks go forward over midnight, so 00:00 does not exist): the later candidate,
 * which is the instant of the jump, so the day starts there and the day before ends there.
 */
export function localMidnight(zone: string, y: number, m: number, d: number): Date {
  const wall = Date.UTC(y, m - 1, d);
  const norm = new Date(wall);
  const [ny, nm, nd] = [norm.getUTCFullYear(), norm.getUTCMonth() + 1, norm.getUTCDate()];
  const candidates = [...new Set([wall - offsetMs(zone, new Date(wall - 36 * HOUR)), wall - offsetMs(zone, new Date(wall + 36 * HOUR))])].sort((a, b) => a - b);
  const valid = candidates.filter((c) => isMidnight(zone, new Date(c), ny, nm, nd));
  return new Date(valid[0] ?? candidates[candidates.length - 1]!);
}

/** The day of `zone` that contains `now`. Throws RangeError for a zone Intl does not know. */
export function dayWindow(now: Date, zone: string): DayWindow {
  const p = partsAt(zone, now);
  return { startIso: localMidnight(zone, p.y, p.m, p.d).toISOString(), endIso: localMidnight(zone, p.y, p.m, p.d + 1).toISOString() };
}
