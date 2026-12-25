import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubError, MAX_RATE_WAIT_MS, createGithubClient, createRateGate } from "./github.ts";

const TOKEN = `ghs_${"a1B2c3D4e5".repeat(4)}`;
function rig(answers: { status: number; headers?: Record<string, string>; body?: unknown }[]) {
  let now = 1_000_000;
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    calls.push(String(url));
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: a.headers ?? {} });
  };
  const gate = createRateGate({ now: () => now });
  const client = createGithubClient({ token: TOKEN, fetch, gate, now: () => now });
  return { client, calls, gate, tick: (ms: number) => { now += ms; }, now: () => now };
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
  const a = rig([{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } }]);
  await assert.rejects(a.client.get("/x"), (e) => limited(e) && e.retryAt === reset * 1000);
  const b = rig([{ status: 429 }]);
  await assert.rejects(b.client.send("POST", "/x", {}), (e) => limited(e) && e.retryAt === b.now() + 60_000 && e.outcomeUnknown === false);
  const c = rig([{ status: 429, headers: { "retry-after": "999999" } }]);
  await assert.rejects(c.client.get("/x"), (e) => limited(e) && e.retryAt === c.now() + MAX_RATE_WAIT_MS);
});

test("a 403 that is a refusal (no rate-limit header) is an answer, not a wait; the gate is shared by every client that holds it", async () => {
  const r = rig([{ status: 403, body: { message: "Resource not accessible by integration" } }]);
  assert.equal((await r.client.get("/user")).status, 403);
  assert.equal(r.gate.blockedUntil(), undefined);
  const limitedOne = rig([{ status: 429, headers: { "retry-after": "10" } }]);
  const sibling = createGithubClient({ token: TOKEN, fetch: async () => { throw new Error("must not be called"); }, gate: limitedOne.gate, now: limitedOne.now });
  await assert.rejects(limitedOne.client.get("/x"), limited);
  await assert.rejects(sibling.get("/y"), limited);
});
