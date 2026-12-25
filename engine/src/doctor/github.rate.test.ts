import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubError, MAX_RATE_WAIT_MS, MAX_SECONDARY_WAITS, MIN_RATE_WAIT_MS, createGithubClient, createRateGate } from "./github.ts";

const TOKEN = `ghs_${"a1B2c3D4e5".repeat(4)}`;
function rig(answers: { status: number; headers?: Record<string, string>; body?: unknown }[]) {
  let now = 1_000_000;
  let mono = 5_000;
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    calls.push(String(url));
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: a.headers ?? {} });
  };
  const gate = createRateGate({ now: () => now, mono: () => mono });
  const client = createGithubClient({ token: TOKEN, fetch, gate, now: () => now });
  return { client, calls, gate, tick: (ms: number) => { now += ms; mono += ms; }, jump: (ms: number) => { now += ms; }, now: () => now };
}
const limited = (e: unknown): e is GithubError => e instanceof GithubError && e.code === "RATE_LIMITED";

test("403 with retry-after: the call fails with the time to wait, and no request goes out until then", async () => {
  const r = rig([{ status: 403, headers: { "retry-after": "30" } }, { status: 200 }]);
  await assert.rejects(r.client.get("/repos/a/b/issues"), (e) => limited(e) && e.retryAt === r.now() + 30_000 && e.outcomeUnknown === false);
  for (let i = 0; i < 5; i++) await assert.rejects(r.client.get("/repos/a/b/issues"), limited);
  assert.equal(r.calls.length, 1, "no busy loop: nothing was sent while the wait lasts");
  r.tick(30_001);
  assert.equal((await r.client.get("/repos/a/b/issues")).status, 200);
  assert.equal(r.calls.length, 2);
});

test("429, and 403 with x-ratelimit-remaining 0, wait for x-ratelimit-reset; a bare 429 waits a minute; the wait is bounded", async () => {
  const reset = Math.floor((1_000_000 + 120_000) / 1000);
  const a = rig([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset), date: new Date(1_000_000).toUTCString() } }]);
  await assert.rejects(a.client.get("/x"), (e) => limited(e) && e.retryAt === a.now() + 120_000);
  const b = rig([{ status: 429 }]);
  await assert.rejects(b.client.send("POST", "/x", {}), (e) => limited(e) && e.retryAt === b.now() + 60_000 && e.outcomeUnknown === false);
  const c = rig([{ status: 429, headers: { "retry-after": "999999" } }]);
  await assert.rejects(c.client.get("/x"), (e) => limited(e) && e.retryAt === c.now() + MAX_RATE_WAIT_MS);
});

test("a 403 that is a refusal (no rate-limit header, no limit message) is an answer, not a wait; the gate is shared by every client that holds it", async () => {
  const r = rig([{ status: 403, body: { message: "Resource not accessible by integration" } }]);
  assert.equal((await r.client.get("/user")).status, 403);
  assert.equal(r.gate.held(), undefined);
  const limitedOne = rig([{ status: 429, headers: { "retry-after": "10" } }]);
  const sibling = createGithubClient({ token: TOKEN, fetch: async () => { throw new Error("must not be called"); }, gate: limitedOne.gate, now: limitedOne.now });
  await assert.rejects(limitedOne.client.get("/x"), limited);
  await assert.rejects(sibling.get("/y"), limited);
});

const resetHeaders = (serverNow: number, inMs: number) => ({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil((serverNow + inMs) / 1000)), date: new Date(serverNow).toUTCString() });

test("AK: the wait is the reset minus the Date of the same answer, so an engine clock minutes ahead or behind holds the gate the same time", async () => {
  for (const skew of [5 * 60_000, -5 * 60_000]) {
    const server = 1_700_000_000_000;
    const r = rig([{ status: 403, headers: resetHeaders(server, 120_000) }, { status: 200 }]);
    r.tick(0); // engine clock is rig's; the server's is `skew` away from it
    const rr = rig([{ status: 403, headers: resetHeaders(r.now() + skew, 120_000) }, { status: 200 }]);
    await assert.rejects(rr.client.get("/x"), (e) => limited(e) && e.retryAt === rr.now() + 120_000);
    rr.tick(119_000);
    await assert.rejects(rr.client.get("/x"), limited);
    rr.tick(2_000);
    assert.equal((await rr.client.get("/x")).status, 200);
  }
});

test("AK: no usable Date means a fixed wait, never none; the wait is bounded below and above", async () => {
  const noDate = rig([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } }]);
  await assert.rejects(noDate.client.get("/x"), (e) => limited(e) && e.retryAt === noDate.now() + 60_000);
  const bad = rig([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "9", date: "not a date" } }]);
  await assert.rejects(bad.client.get("/x"), (e) => limited(e) && e.retryAt === bad.now() + 60_000);
  const past = rig([{ status: 403, headers: resetHeaders(1_700_000_000_000, -3_600_000) }]);
  await assert.rejects(past.client.get("/x"), (e) => limited(e) && e.retryAt === past.now() + MIN_RATE_WAIT_MS);
  const far = rig([{ status: 403, headers: resetHeaders(1_700_000_000_000, 30 * 86_400_000) }]);
  await assert.rejects(far.client.get("/x"), (e) => limited(e) && e.retryAt === far.now() + MAX_RATE_WAIT_MS);
});

test("AK: a jump of the wall clock neither opens the gate early nor keeps it closed", async () => {
  const fwd = rig([{ status: 429, headers: { "retry-after": "60" } }, { status: 200 }]);
  await assert.rejects(fwd.client.get("/x"), limited);
  fwd.jump(3 * 3_600_000);
  await assert.rejects(fwd.client.get("/x"), limited);
  assert.equal(fwd.calls.length, 1, "the wall clock moved hours ahead and the gate still holds");
  fwd.tick(61_000);
  assert.equal((await fwd.client.get("/x")).status, 200);
  const back = rig([{ status: 429, headers: { "retry-after": "60" } }, { status: 200 }]);
  await assert.rejects(back.client.get("/x"), limited);
  back.jump(-3 * 3_600_000);
  back.tick(61_000);
  assert.equal((await back.client.get("/x")).status, 200, "the wall clock moved hours back and the gate still opens on time");
});

const secondary = { status: 403, body: { message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." } };

test("a secondary limit (403, no retry-after, no remaining 0) is waited out: a minute, then longer each time, bounded in count; a plain missing permission is not", async () => {
  const r = rig([secondary]);
  const waits: number[] = [];
  for (let i = 0; i < MAX_SECONDARY_WAITS; i++) {
    await assert.rejects(r.client.get("/x"), (e) => { if (!limited(e)) return false; waits.push(e.retryAt! - r.now()); return true; });
    r.tick(MAX_RATE_WAIT_MS + 1);
  }
  assert.deepEqual(waits, [60_000, 120_000, 240_000, 480_000, 900_000]);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(r.client.get("/x"), (e) => limited(e) && e.retryAt === r.now() + MAX_RATE_WAIT_MS && /permissions/.test(e.message));
    r.tick(MAX_RATE_WAIT_MS + 1);
  }
  await assert.rejects(r.client.get("/x"), limited);
  const sent = r.calls.length;
  for (let i = 0; i < 20; i++) await assert.rejects(r.client.get("/x"), limited);
  assert.equal(r.calls.length, sent, "after the bound the gate stays closed: no request per tick");
  const perm = rig([{ status: 403, body: { message: "Resource not accessible by integration" } }]);
  for (let i = 0; i < 3; i++) assert.equal((await perm.client.get("/x")).status, 403);
  assert.equal(perm.calls.length, 3, "a missing permission is sent again at once and is never a wait");
});

test("a good answer ends the series of secondary limits", async () => {
  const r = rig([secondary, { status: 200 }, secondary]);
  await assert.rejects(r.client.get("/x"), (e) => limited(e) && e.retryAt === r.now() + 60_000);
  r.tick(61_000);
  assert.equal((await r.client.get("/x")).status, 200);
  await assert.rejects(r.client.get("/x"), (e) => limited(e) && e.retryAt === r.now() + 60_000, "the count started over");
});
