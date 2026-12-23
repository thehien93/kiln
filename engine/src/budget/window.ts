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

/** The instant at which the local calendar date y-m-d starts (m and d may overflow: day 32 is the next month). */
function localMidnight(zone: string, y: number, m: number, d: number): Date {
  const wall = Date.UTC(y, m - 1, d);
  const first = wall - offsetMs(zone, new Date(wall));
  return new Date(wall - offsetMs(zone, new Date(first)));
}

/** The day of `zone` that contains `now`. Throws RangeError for a zone Intl does not know. */
export function dayWindow(now: Date, zone: string): DayWindow {
  const p = partsAt(zone, now);
  return { startIso: localMidnight(zone, p.y, p.m, p.d).toISOString(), endIso: localMidnight(zone, p.y, p.m, p.d + 1).toISOString() };
}
