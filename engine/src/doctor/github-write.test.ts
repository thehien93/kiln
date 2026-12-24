import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubError, MAX_GITHUB_REQUEST_BYTES, createGithubClient } from "./github.ts";
import { TOKEN } from "./test-fixtures.ts";

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof GithubError);
    return e;
  }
  throw new Error("did not throw");
};

test("a write sends its method, a JSON body, the token and the given user agent, once, with no redirect", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const c = createGithubClient({ token: TOKEN, userAgent: "kiln-pr", fetch: async (u, init) => (seen.push({ url: String(u), init: init ?? {} }), new Response('{"ok":1}', { status: 201 })) });
  assert.deepEqual(await c.send("POST", "/repos/a/b/pulls", { x: 1 }), { status: 201, body: { ok: 1 } });
  assert.equal(seen.length, 1);
  const { url, init } = seen[0]!;
  const h = init.headers as Record<string, string>;
  assert.equal(url, "https://api.github.com/repos/a/b/pulls");
  assert.equal(init.method, "POST");
  assert.equal(init.body, '{"x":1}');
  assert.equal(init.redirect, "error");
  assert.equal(h["Authorization"], `Bearer ${TOKEN}`);
  assert.equal(h["Content-Type"], "application/json");
  assert.equal(h["User-Agent"], "kiln-pr");
});

test("a read sends no body and keeps the doctor's user agent", async () => {
  let init: RequestInit | undefined;
  await createGithubClient({ token: TOKEN, fetch: async (_u, i) => ((init = i), new Response("{}")) }).get("/x");
  assert.equal(init?.method, "GET");
  assert.equal(init?.body, undefined);
  assert.equal((init?.headers as Record<string, string>)["User-Agent"], "kiln-doctor");
  assert.equal((init?.headers as Record<string, string>)["Content-Type"], undefined);
});

test("a write that fails after it was sent has an unknown outcome in every way it can fail; a read never does", async () => {
  const hang: typeof fetch = (_u, init) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" }))));
  const cases: [string, typeof fetch, string][] = [
    ["network", async () => Promise.reject(new TypeError("x")), "NETWORK"],
    ["timeout", hang, "TIMEOUT"],
    ["too large", async () => new Response("x".repeat(100)), "TOO_LARGE"],
    ["not json", async () => new Response("<html>"), "NOT_JSON"],
    ["not utf-8", async () => new Response(new Uint8Array([0x22, 0xff, 0x22])), "NOT_JSON"],
  ];
  for (const [name, f, expected] of cases) {
    const c = createGithubClient({ token: TOKEN, fetch: f, timeoutMs: 20, maxBodyBytes: 50 });
    const w = await code(c.send("PATCH", "/x", {}));
    assert.deepEqual([w.code, w.outcomeUnknown], [expected, true], `write ${name}`);
    const r = await code(c.get("/x"));
    assert.deepEqual([r.code, r.outcomeUnknown], [expected, false], `read ${name}`);
  }
});

test("a request that never left is not an unknown outcome: a bad path, or a body over the limit", async () => {
  let calls = 0;
  const c = createGithubClient({ token: TOKEN, fetch: async () => (calls++, new Response("{}")) });
  const bad = await code(c.send("POST", "/a/../b", {}));
  assert.deepEqual([bad.code, bad.outcomeUnknown], ["BAD_REQUEST", false]);
  const big = await code(c.send("POST", "/x", { t: "é".repeat(MAX_GITHUB_REQUEST_BYTES / 2) }));
  assert.deepEqual([big.code, big.outcomeUnknown], ["TOO_LARGE", false]);
  assert.equal(calls, 0);
  await c.send("POST", "/x", { t: "é".repeat(MAX_GITHUB_REQUEST_BYTES / 2 - 20) });
  assert.equal(calls, 1, "just under the limit is sent");
});
