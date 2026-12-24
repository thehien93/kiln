import assert from "node:assert/strict";
import { test } from "node:test";
import { dayWindow as budgetDay } from "../budget/window.ts";
import { assertTimeZone, dateOf, dayWindow, inWindow, parseDate } from "./window.ts";

const iso = (w: { from: Date; to: Date }): [string, string] => [w.from.toISOString(), w.to.toISOString()];

test("a UTC day runs from 00:00Z to 00:00Z", () => {
  assert.deepEqual(iso(dayWindow("2026-12-06", "UTC")), ["2026-12-06T00:00:00.000Z", "2026-12-07T00:00:00.000Z"]);
});

test("a day in Ho Chi Minh (UTC+7) starts at 17:00Z the evening before", () => {
  assert.deepEqual(iso(dayWindow("2026-12-06", "Asia/Ho_Chi_Minh")), ["2026-12-05T17:00:00.000Z", "2026-12-06T17:00:00.000Z"]);
});

test("a day with a daylight saving change is 23 or 25 hours long", () => {
  const spring = dayWindow("2026-03-08", "America/New_York");
  assert.deepEqual(iso(spring), ["2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
  const autumn = dayWindow("2026-11-01", "America/New_York");
  assert.deepEqual(iso(autumn), ["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]);
  assert.equal((autumn.to.getTime() - autumn.from.getTime()) / 3_600_000, 25);
});

test("the window is half open: the start is in, the end is out", () => {
  const w = dayWindow("2026-12-06", "UTC");
  assert.ok(inWindow(w.from, w));
  assert.ok(!inWindow(w.to, w));
  assert.ok(inWindow(new Date(w.to.getTime() - 1), w));
});

test("dateOf gives the calendar date in the zone", () => {
  const at = new Date("2026-12-06T20:00:00Z");
  assert.equal(dateOf(at, "UTC"), "2026-12-06");
  assert.equal(dateOf(at, "Asia/Ho_Chi_Minh"), "2026-12-07");
  assert.equal(dateOf(at, "America/Los_Angeles"), "2026-12-06");
});

test("bad dates and unknown zones are RangeErrors", () => {
  for (const d of ["2026-02-30", "2026-1-1", "26-01-01", "2026-13-01", "", "2026-12-06T00:00", "yesterday"]) assert.throws(() => parseDate(d), RangeError, d);
  assert.throws(() => assertTimeZone("Not/AZone"), RangeError);
  assert.throws(() => dayWindow("2026-12-06", "Not/AZone"), RangeError);
  assert.doesNotThrow(() => parseDate("2024-02-29"));
});

test("a zone east of UTC whose daylight saving change falls between UTC midnight and local midnight needs the second offset lookup", () => {
  // Sydney springs forward at 2026-10-03T16:00Z. UTC midnight of 10-04 is already after the change (+11), but local
  // midnight of 10-04 (10-03T14:00Z) is before it (+10): a single lookup gives 13:00Z, one hour early.
  assert.deepEqual(iso(dayWindow("2026-10-04", "Australia/Sydney")), ["2026-10-03T14:00:00.000Z", "2026-10-04T13:00:00.000Z"]);
  // It falls back at 2026-04-04T16:00Z: UTC midnight of 04-05 is after it (+10), local midnight (04-04T13:00Z) before it (+11).
  assert.deepEqual(iso(dayWindow("2026-04-05", "Australia/Sydney")), ["2026-04-04T13:00:00.000Z", "2026-04-05T14:00:00.000Z"]);
});

test("a zone whose clocks skip midnight: the day starts at the jump, the day before ends there, and the budget cuts the same day", () => {
  // Havana springs forward at local 00:00 on 2026-03-08 (05:00Z): 00:00 does not exist.
  const day = dayWindow("2026-03-08", "America/Havana");
  const before = dayWindow("2026-03-07", "America/Havana");
  assert.equal(day.from.toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(before.to.toISOString(), day.from.toISOString());
  assert.equal(day.to.toISOString(), "2026-03-09T04:00:00.000Z");
  // the budget module's day for an instant inside that date is the same window, for these zones and dates
  for (const [date, tz] of [["2026-03-08", "America/Havana"], ["2026-10-04", "Australia/Sydney"], ["2026-11-01", "America/New_York"], ["2026-12-06", "Asia/Ho_Chi_Minh"]] as const) {
    const w = dayWindow(date, tz);
    const b = budgetDay(new Date(w.from.getTime() + 3_600_000), tz);
    assert.deepEqual([w.from.toISOString(), w.to.toISOString()], [b.startIso, b.endIso], `${date} ${tz}`);
  }
});
