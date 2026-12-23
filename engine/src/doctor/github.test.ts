import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubClient, GithubError } from "./github.ts";
import { TOKEN } from "./test-fixtures.ts";

const ok = (body: string, status = 200): typeof fetch => async () => new Response(body, { status });
const client = (f: typeof fetch, extra: { maxBodyBytes?: number; timeoutMs?: number } = {}) => createGithubClient({ token: TOKEN, fetch: f, ...extra });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof GithubError);
    return e.code;
  }
  return "none";
};

test("a JSON answer is parsed, an empty one is undefined, the status is passed through", async () => {
  assert.deepEqual(await client(ok('{"a":1}', 403)).get("/x"), { status: 403, body: { a: 1 } });
  assert.deepEqual(await client(ok("", 404)).get("/x"), { status: 404, body: undefined });
});

test("the body limit is counted in bytes, not characters, at the boundary", async () => {
  const body = (n: number) => `"${"é".repeat(n)}"`; // 2 + 2n bytes, n + 2 characters
  const limit = 100;
  const c = client(async (url) => new Response(body(Number(new URL(String(url)).searchParams.get("n")))), { maxBodyBytes: limit });
  assert.equal((await c.get("/x?n=49")).status, 200); // exactly 100 bytes
  assert.equal(await code(c.get("/x?n=50")), "TOO_LARGE"); // 102 bytes, 52 characters
});

test("a body that is not valid UTF-8 or not JSON is refused", async () => {
  assert.equal(await code(client(async () => new Response(new Uint8Array([0x22, 0xff, 0x22]))).get("/x")), "NOT_JSON");
  assert.equal(await code(client(ok("<html>")).get("/x")), "NOT_JSON");
});

test("a redirect, a network error and a timeout are errors with fixed messages that do not hold the token", async () => {
  let seen: RequestInit | undefined;
  const redirecting: typeof fetch = async (_u, init) => {
    seen = init;
    throw new TypeError(`redirect with ${TOKEN}`);
  };
  const c = client(redirecting);
  const err = await c.get("/x").catch((e: unknown) => e);
  assert.ok(err instanceof GithubError && err.code === "NETWORK");
  assert.equal(String(err.message).includes(TOKEN), false);
  assert.equal(seen?.redirect, "error");
  const hang: typeof fetch = (_u, init) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" }))));
  assert.equal(await code(client(hang, { timeoutMs: 20 }).get("/x")), "TIMEOUT");
});

test("the token goes in the Authorization header to the api base only, and the path is checked", async () => {
  const urls: string[] = [];
  let auth = "";
  const c = client(async (u, init) => {
    urls.push(String(u));
    auth = (init?.headers as Record<string, string>)["Authorization"] ?? "";
    return new Response("{}");
  });
  await c.get("/repos/a/b");
  assert.deepEqual(urls, ["https://api.github.com/repos/a/b"]);
  assert.equal(auth, `Bearer ${TOKEN}`);
  for (const bad of ["repos/a", "/a/../b", "//evil.com", "/a b", "/a\n", "https://evil.com/x"]) assert.equal(await code(c.get(bad)), "BAD_REQUEST", bad);
  assert.equal(urls.length, 1);
});

test("a base url that is not https (except localhost) is refused", () => {
  assert.throws(() => createGithubClient({ token: TOKEN, apiBaseUrl: "http://api.github.com" }));
  assert.throws(() => createGithubClient({ token: TOKEN, apiBaseUrl: "https://u:p@api.github.com" }));
  createGithubClient({ token: TOKEN, apiBaseUrl: "http://localhost:1234" });
});
