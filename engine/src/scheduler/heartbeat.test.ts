import assert from "node:assert/strict";
import { test } from "node:test";
import { createHeartbeat } from "./heartbeat.ts";

function setup() {
  let t = 1_000_000;
  const renewals: number[] = [];
  const errors: unknown[] = [];
  let failNext = false;
  const hb = createHeartbeat({
    now: () => t, heartbeatMs: 60_000, stallMs: 300_000,
    renew: () => { if (failNext) { failNext = false; throw new Error("busy"); } renewals.push(t); },
    onRenewError: (e) => errors.push(e),
  });
  return { hb, renewals, errors, at: (ms: number) => { t = 1_000_000 + ms; }, failNext: () => { failNext = true; } };
}

test("events renew the lease at most once per 60 s", () => {
  const s = setup();
  for (const ms of [1_000, 30_000, 59_999]) { s.at(ms); s.hb.event(); }
  assert.deepEqual(s.renewals, []);
  s.at(60_000); s.hb.event();
  s.at(61_000); s.hb.event();
  s.at(120_000); s.hb.event();
  assert.deepEqual(s.renewals.map((r) => r - 1_000_000), [60_000, 120_000]);
});

test("stall: exactly 5 minutes without an event; an event resets the clock", () => {
  const s = setup();
  s.at(299_999);
  assert.equal(s.hb.stalled(), false);
  s.at(300_000);
  assert.equal(s.hb.stalled(), true);
  s.at(300_000); s.hb.event();
  assert.equal(s.hb.stalled(), false);
  s.at(599_999);
  assert.equal(s.hb.stalled(), false);
  s.at(600_000);
  assert.equal(s.hb.stalled(), true);
});

test("a silent agent never renews: the lease is left to run out", () => {
  const s = setup();
  s.at(290_000);
  assert.deepEqual(s.renewals, []);
});

test("a failed renewal is reported, and the next event tries again at once", () => {
  const s = setup();
  s.at(60_000); s.failNext(); s.hb.event();
  assert.equal(s.errors.length, 1);
  assert.deepEqual(s.renewals, []);
  s.at(61_000); s.hb.event();
  assert.deepEqual(s.renewals.map((r) => r - 1_000_000), [61_000]);
});

test("stallMs must exceed heartbeatMs", () => {
  assert.throws(() => createHeartbeat({ now: () => 0, heartbeatMs: 60_000, stallMs: 60_000, renew: () => {}, onRenewError: () => {} }), RangeError);
});

test("clock stepped back: the next event renews at once and the stall clock starts again from the new time", () => {
  let t = 1_000_000;
  let renewals = 0;
  const hb = createHeartbeat({ now: () => t, heartbeatMs: 60_000, stallMs: 300_000, renew: () => { renewals++; }, onRenewError: () => {} });
  t += 100_000; hb.event();
  assert.equal(renewals, 1);
  t -= 3_600_000; // an hour back
  assert.equal(hb.stalled(), false, "a negative idle time is not a stall");
  hb.event();
  assert.equal(renewals, 2, "renewed at once: the old baseline lay an hour in the future");
  t += 299_999; assert.equal(hb.stalled(), false);
  t += 1; assert.equal(hb.stalled(), true, "five minutes after the step, a stall");
});

test("clock stepped forward: a silent run is stalled at once, an event after the jump still renews", () => {
  let t = 0;
  let renewals = 0;
  const hb = createHeartbeat({ now: () => t, heartbeatMs: 60_000, stallMs: 300_000, renew: () => { renewals++; }, onRenewError: () => {} });
  t += 3_600_000;
  assert.equal(hb.stalled(), true);
  hb.event();
  assert.deepEqual([renewals, hb.stalled()], [1, false]);
});

test("clock stepped back an hour and the task is silent: it is found stalled one stall limit after the step, not an hour later", () => {
  let t = 5_000_000;
  const hb = createHeartbeat({ now: () => t, heartbeatMs: 60_000, stallMs: 300_000, renew: () => {}, onRenewError: () => {} });
  t += 10_000; hb.event();
  t -= 3_600_000;
  assert.equal(hb.stalled(), false, "the check right after the step restarts the clock");
  t += 299_999; assert.equal(hb.stalled(), false);
  t += 10_000; assert.equal(hb.stalled(), true, "within the stall limit plus one 10 s check");
});

test("clock stepped back and the task beats every 30 s: never stalled, renewed within a heartbeat", () => {
  let t = 5_000_000;
  let renewals = 0;
  const hb = createHeartbeat({ now: () => t, heartbeatMs: 60_000, stallMs: 300_000, renew: () => { renewals++; }, onRenewError: () => {} });
  t -= 3_600_000;
  for (let i = 0; i < 40; i++) { t += 30_000; hb.event(); assert.equal(hb.stalled(), false); }
  assert.ok(renewals >= 19, `renewals ${renewals}`);
});
