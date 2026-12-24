import assert from "node:assert/strict";
import { test } from "node:test";
import { dayWindow } from "./window.ts";

test("UTC day: midnight to midnight", () => {
  assert.deepEqual(dayWindow(new Date("2026-12-24T15:30:00Z"), "UTC"), { startIso: "2026-12-24T00:00:00.000Z", endIso: "2026-12-25T00:00:00.000Z" });
});

test("the same instant is two different days in two zones", () => {
  const at = new Date("2026-12-24T20:00:00Z");
  assert.equal(dayWindow(at, "UTC").startIso, "2026-12-24T00:00:00.000Z");
  // Ho Chi Minh is UTC+7: 20:00Z is already 03:00 of the 25th there.
  assert.deepEqual(dayWindow(at, "Asia/Ho_Chi_Minh"), { startIso: "2026-12-24T17:00:00.000Z", endIso: "2026-12-25T17:00:00.000Z" });
  // New York is UTC-5 in December: 20:00Z is 15:00 of the 24th.
  assert.deepEqual(dayWindow(at, "America/New_York"), { startIso: "2026-12-24T05:00:00.000Z", endIso: "2026-12-25T05:00:00.000Z" });
});

test("the instant of local midnight belongs to the new day, the instant before it to the old one", () => {
  const z = "Asia/Ho_Chi_Minh";
  assert.equal(dayWindow(new Date("2026-12-24T17:00:00Z"), z).startIso, "2026-12-24T17:00:00.000Z");
  assert.equal(dayWindow(new Date("2026-12-24T16:59:59Z"), z).startIso, "2026-12-23T17:00:00.000Z");
});

test("a day with a DST change is 23 or 25 hours long", () => {
  const spring = dayWindow(new Date("2026-03-08T12:00:00Z"), "America/New_York");
  assert.deepEqual(spring, { startIso: "2026-03-08T05:00:00.000Z", endIso: "2026-03-09T04:00:00.000Z" });
  const autumn = dayWindow(new Date("2026-11-01T12:00:00Z"), "America/New_York");
  assert.deepEqual(autumn, { startIso: "2026-11-01T04:00:00.000Z", endIso: "2026-11-02T05:00:00.000Z" });
});

test("an unknown zone is an error, not UTC", () => {
  assert.throws(() => dayWindow(new Date(), "Mars/Olympus"), RangeError);
});

test("a zone where midnight does not exist on one day: that day starts at its first instant (01:00) and nothing is lost or counted twice", () => {
  // Brazil moved the clocks at 00:00 to 01:00 on 2018-11-04 (UTC-3 to UTC-2).
  const z = "America/Sao_Paulo";
  const before = dayWindow(new Date("2018-11-03T12:00:00Z"), z);
  const day = dayWindow(new Date("2018-11-04T12:00:00Z"), z);
  const after = dayWindow(new Date("2018-11-05T12:00:00Z"), z);
  assert.deepEqual(before, { startIso: "2018-11-03T03:00:00.000Z", endIso: "2018-11-04T03:00:00.000Z" });
  assert.equal(day.startIso, "2018-11-04T03:00:00.000Z", "the instant 00:00 -03 is the first instant of the 4th: local 01:00 -02");
  assert.equal(before.endIso, day.startIso, "no gap");
  assert.equal(day.endIso, after.startIso, "no overlap");
  assert.equal(after.startIso, "2018-11-05T02:00:00.000Z");
});

test("every instant of a year is inside its window, and the windows follow each other, in zones with and without DST", () => {
  for (const zone of ["UTC", "America/New_York", "America/Sao_Paulo", "Europe/London", "Asia/Ho_Chi_Minh", "Australia/Lord_Howe", "Pacific/Apia"]) {
    let previous: ReturnType<typeof dayWindow> | undefined;
    for (let t = Date.UTC(2026, 0, 1, 0, 30); t < Date.UTC(2027, 0, 1); t += 6 * 3600 * 1000) {
      const w = dayWindow(new Date(t), zone);
      assert.ok(w.startIso <= new Date(t).toISOString() && new Date(t).toISOString() < w.endIso, `${zone} ${new Date(t).toISOString()}`);
      if (previous !== undefined) assert.ok(w.startIso === previous.startIso || w.startIso === previous.endIso, `${zone} ${new Date(t).toISOString()}: the same window or the next one, no gap and no overlap`);
      previous = w;
    }
  }
});

test("a zone where midnight happens twice (clocks go back at 01:00 to 00:00): the day starts at the first midnight and is 25 hours long", () => {
  // Cuba, 2026-11-01: 00:00 CDT (UTC-4) is 04:00Z, the clocks go back, and 00:00 CST (UTC-5) is 05:00Z.
  const z = "America/Havana";
  const day = dayWindow(new Date("2026-11-01T12:00:00Z"), z);
  assert.deepEqual(day, { startIso: "2026-11-01T04:00:00.000Z", endIso: "2026-11-02T05:00:00.000Z" });
  assert.equal(dayWindow(new Date("2026-11-01T04:30:00Z"), z).startIso, day.startIso, "the first 00:30");
  assert.equal(dayWindow(new Date("2026-11-01T05:30:00Z"), z).startIso, day.startIso, "the second 00:30 is the same day");
  assert.equal(dayWindow(new Date("2026-11-01T03:59:00Z"), z).endIso, day.startIso);
});
