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
