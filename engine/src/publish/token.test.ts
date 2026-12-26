import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRateGate } from "../doctor/github.ts";
import { PublishError } from "./errors.ts";
import { assertApiBase, createTokenProvider, type TokenProviderOptions } from "./token.ts";

// Generated here, never read from disk: one key for the whole file.
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const REPO = "acme/widgets";
const TOKEN = "ghs_FAKEfakeFAKEfakeFAKEfake0123456789";

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

let server: Server;
let base: string;
const seen: Seen[] = [];
let handler: (req: IncomingMessage, res: ServerResponse, s: Seen) => void = () => {};
let now = new Date("2026-12-01T10:00:00Z");

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const s: Seen = { method: req.method, url: req.url, headers: req.headers, body };
      seen.push(s);
      handler(req, res, s);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
afterEach(() => {
  seen.length = 0;
  now = new Date("2026-12-01T10:00:00Z");
});

function answer(over: Record<string, unknown> = {}, expiresInMs = 3_600_000): string {
  return JSON.stringify({
    token: TOKEN,
    expires_at: new Date(now.getTime() + expiresInMs).toISOString(),
    permissions: { contents: "write", pull_requests: "write", checks: "read", statuses: "read", metadata: "read" },
    repository_selection: "selected",
    repositories: [{ full_name: REPO }],
    ...over,
  });
}

function reply(status: number, body: string): void {
  handler = (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(body);
  };
}

function provider(over: Partial<TokenProviderOptions> = {}) {
  return createTokenProvider({
    appId: "12345", privateKey: pem, installationId: "678", repository: REPO, clock: () => now, apiBaseUrl: base, ...over,
  });
}

async function codeOf(p: Promise<unknown>): Promise<PublishError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof PublishError, String(e));
    return e;
  }
  assert.fail("expected a rejection");
}

function assertClean(e: PublishError): void {
  const all = [e.message, e.stack ?? "", JSON.stringify(e.details), JSON.stringify(e)].join("\n");
  assert.equal(all.includes(TOKEN), false);
  assert.equal(/eyJ[A-Za-z0-9_-]{10,}/.test(all), false, "no JWT");
  assert.equal(all.includes("BEGIN"), false);
}

describe("token provider", () => {
  test("asks for one repository with the spec 7.2 permissions and a valid RS256 JWT", async () => {
    reply(201, answer());
    const t = await provider().getToken();
    assert.equal(t.token, TOKEN);
    assert.equal(t.expiresAt.toISOString(), "2026-12-01T11:00:00.000Z");
    assert.equal(seen.length, 1);
    const s = seen[0]!;
    assert.equal(s.method, "POST");
    assert.equal(s.url, "/app/installations/678/access_tokens");
    assert.deepEqual(JSON.parse(s.body), {
      repositories: ["widgets"],
      permissions: { contents: "write", pull_requests: "write", checks: "read", statuses: "read" },
    });
    assert.equal(s.body.includes("workflows"), false);
    const auth = s.headers["authorization"] ?? "";
    assert.match(auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const [h, p, sig] = auth.slice(7).split(".") as [string, string, string];
    assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as { iat: number; exp: number; iss: string };
    const nowSec = Math.floor(now.getTime() / 1000);
    assert.equal(claims.iss, "12345");
    assert.equal(claims.iat, nowSec - 60);
    assert.ok(claims.exp - nowSec <= 600 && claims.exp > nowSec);
    assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), rsa.publicKey, Buffer.from(sig, "base64url")));
  });

  test("caches until shortly before expiry, then asks again (injected clock)", async () => {
    reply(201, answer());
    const p = provider();
    await p.getToken();
    now = new Date(now.getTime() + 54 * 60_000); // 6 minutes left: still cached
    await p.getToken();
    assert.equal(seen.length, 1);
    now = new Date(now.getTime() + 2 * 60_000); // 4 minutes left: inside the 5 minute skew
    reply(201, answer());
    await p.getToken();
    assert.equal(seen.length, 2);
  });

  test("invalidate forces a new request", async () => {
    reply(201, answer());
    const p = provider();
    await p.getToken();
    p.invalidate();
    await p.getToken();
    assert.equal(seen.length, 2);
  });

  test("concurrent callers share one request", async () => {
    reply(201, answer());
    const p = provider();
    await Promise.all([p.getToken(), p.getToken(), p.getToken()]);
    assert.equal(seen.length, 1);
  });

  test("a failure is not cached", async () => {
    const p = provider();
    reply(500, "{}");
    await codeOf(p.getToken());
    reply(201, answer());
    assert.equal((await p.getToken()).token, TOKEN);
  });

  const statuses: [number, string, boolean][] = [
    [401, "TOKEN_UNAUTHORIZED", false],
    [403, "TOKEN_FORBIDDEN", false],
    [404, "TOKEN_NOT_FOUND", false],
    [429, "RATE_LIMITED", true],
    [500, "TOKEN_SERVER", true],
    [503, "TOKEN_SERVER", true],
    [418, "TOKEN_MALFORMED", false],
  ];
  for (const [status, code, retryable] of statuses) {
    test(`status ${status} is ${code}, without the body or the JWT`, async () => {
      reply(status, JSON.stringify({ message: `echo ${TOKEN} BEGIN KEY`, token: TOKEN }));
      const e = await codeOf(provider().getToken());
      assert.equal(e.code, code);
      assert.equal(e.retryable, retryable);
      assertClean(e);
    });
  }

  function replyWith(status: number, headers: Record<string, string>): void {
    handler = (_req, res) => {
      res.writeHead(status, { "content-type": "application/json", connection: "close", ...headers });
      res.end("{}");
    };
  }

  test("a 403 with Retry-After is a retryable rate limit that carries the delay", async () => {
    replyWith(403, { "retry-after": "30" });
    const e = await codeOf(provider().getToken());
    assert.equal(e.code, "RATE_LIMITED");
    assert.equal(e.retryable, true);
    assert.equal(e.details["retryAfterMs"], 30_000);
  });

  test("a 403 with an exhausted x-ratelimit budget waits until its reset, read against the Date of the same answer (the engine clock may be far off)", async () => {
    for (const skew of [0, 5 * 60_000, -5 * 60_000]) {
      const serverNow = now.getTime() + skew;
      replyWith(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(serverNow / 1000) + 120), date: new Date(serverNow).toUTCString() });
      const e = await codeOf(provider().getToken());
      assert.equal(e.code, "RATE_LIMITED");
      assert.ok(Math.abs((e.details["retryAfterMs"] as number) - 120_000) <= 1000, `skew ${skew}: ${String(e.details["retryAfterMs"])}`);
    }
  });

  test("an exhausted budget without a Date waits a fixed minute, never none", async () => {
    handler = (_req, res) => { res.sendDate = false; res.writeHead(403, { connection: "close", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "5" }); res.end("{}"); };
    const e = await codeOf(provider().getToken());
    assert.equal(e.details["retryAfterMs"], 60_000);
  });

  test("the token request goes through the shared gate: a limit it sees holds the others, a limit the others saw stops it before a request is sent", async () => {
    const gate = createRateGate();
    replyWith(429, { "retry-after": "30" });
    const p = provider({ gate });
    await codeOf(p.getToken());
    assert.ok(gate.held() !== undefined, "the limit it saw holds the gate of the engine");
    let sent = 0;
    handler = (_req, res) => { sent++; res.writeHead(200); res.end("{}"); };
    const e = await codeOf(p.getToken());
    assert.deepEqual([e.code, e.retryable, sent], ["RATE_LIMITED", true, 0]);
    const other = createRateGate();
    other.hold(60_000);
    const e2 = await codeOf(provider({ gate: other }).getToken());
    assert.deepEqual([e2.code, sent], ["RATE_LIMITED", 0]);
  });

  test("a 429 without any header is retryable with an unknown delay; a plain 403 is not retryable", async () => {
    replyWith(429, {});
    const rl = await codeOf(provider().getToken());
    assert.deepEqual([rl.code, rl.retryable, rl.details["retryAfterMs"]], ["RATE_LIMITED", true, null]);
    replyWith(403, { "x-ratelimit-remaining": "4999" });
    const forbidden = await codeOf(provider().getToken());
    assert.deepEqual([forbidden.code, forbidden.retryable], ["TOKEN_FORBIDDEN", false]);
  });

  const malformed: [string, string][] = [
    ["not json", "<html>"],
    ["empty object", "{}"],
    ["no token", answer({ token: undefined })],
    ["token with spaces", answer({ token: "a b c d e f g h" })],
    ["token too short", answer({ token: "abc" })],
    ["bad expires_at", answer({ expires_at: "tomorrow" })],
    ["no expires_at", answer({ expires_at: undefined })],
    ["already expired", answer({}, -1000)],
    ["all repositories", answer({ repository_selection: "all", repositories: undefined })],
    ["another repository", answer({ repositories: [{ full_name: "acme/other" }] })],
    ["two repositories", answer({ repositories: [{ full_name: REPO }, { full_name: "acme/other" }] })],
    ["a permission nobody asked for", answer({ permissions: { contents: "write", workflows: "write" } })],
    ["a wider level than asked", answer({ permissions: { contents: "write", checks: "write" } })],
    ["too large", JSON.stringify({ pad: "x".repeat(300 * 1024) })],
  ];
  for (const [name, body] of malformed) {
    test(`malformed answer: ${name}`, async () => {
      reply(201, body);
      const e = await codeOf(provider().getToken());
      assert.equal(e.code, "TOKEN_MALFORMED");
      assertClean(e);
    });
  }

  test("a server that never answers times out", async () => {
    handler = () => {};
    const e = await codeOf(provider({ timeoutMs: 150 }).getToken());
    assert.equal(e.code, "TOKEN_TIMEOUT");
    assert.equal(e.retryable, true);
    server.closeAllConnections();
  });

  test("a body that stalls after the headers also times out", async () => {
    handler = (_req, res) => {
      res.writeHead(201, { "content-type": "application/json", connection: "close" });
      res.write("{");
    };
    const e = await codeOf(provider({ timeoutMs: 150 }).getToken());
    assert.equal(e.code, "TOKEN_TIMEOUT");
    server.closeAllConnections();
  });

  test("a refused connection is TOKEN_NETWORK", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    const e = await codeOf(provider({ apiBaseUrl: `http://127.0.0.1:${port}` }).getToken());
    assert.equal(e.code, "TOKEN_NETWORK");
    assertClean(e);
  });

  test("a redirect is not followed, so the JWT never goes elsewhere", async () => {
    const other = createServer((_req, res) => res.end(answer()));
    const otherSeen: string[] = [];
    other.on("request", (req) => otherSeen.push(req.headers["authorization"] ?? ""));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/steal`;
    handler = (_req, res) => {
      res.writeHead(307, { location: otherUrl });
      res.end();
    };
    const e = await codeOf(provider().getToken());
    assert.equal(e.code, "TOKEN_NETWORK");
    assert.deepEqual(otherSeen, []);
    other.closeAllConnections();
    other.close();
  });

  test("a failing custom fetch that carries the request in its error leaks nothing", async () => {
    const leaky: typeof fetch = (_url, init) => {
      throw Object.assign(new Error(`boom ${JSON.stringify(init?.headers)}`), { cause: init });
    };
    const e = await codeOf(provider({ fetch: leaky }).getToken());
    assert.equal(e.code, "TOKEN_NETWORK");
    assertClean(e);
  });
});

describe("token provider configuration", () => {
  test("api base: https anywhere, http only for exact localhost hosts", () => {
    assert.equal(assertApiBase("https://api.github.com"), "https://api.github.com");
    assert.equal(assertApiBase("https://ghe.example.com/api/v3/"), "https://ghe.example.com/api/v3");
    assert.equal(assertApiBase("http://localhost:1234"), "http://localhost:1234");
    assert.equal(assertApiBase("http://127.0.0.1:1234"), "http://127.0.0.1:1234");
    assert.equal(assertApiBase("http://[::1]:1234"), "http://[::1]:1234");
    for (const bad of [
      "http://api.github.com", "http://localhost.evil.com", "http://evil.com/localhost", "http://127.0.0.1.evil.com",
      "ftp://localhost", "https://user:pw@api.github.com", "https://api.github.com?x=1", "nonsense", "",
    ]) {
      assert.throws(() => assertApiBase(bad), (e: unknown) => e instanceof PublishError && e.code === "TOKEN_CONFIG", bad);
    }
  });

  test("the workflows permission, and any other unlisted one, is refused", () => {
    for (const permissions of [{ workflows: "write" }, { administration: "write" }, { contents: "admin" }, {}] as const) {
      assert.throws(
        () => provider({ permissions: permissions as never }),
        (e: unknown) => e instanceof PublishError && e.code === "TOKEN_CONFIG",
      );
    }
  });

  test("narrower permissions are sent as given", async () => {
    reply(201, answer({ permissions: { contents: "write", metadata: "read" } }));
    await provider({ permissions: { contents: "write" } }).getToken();
    assert.deepEqual(JSON.parse(seen[0]!.body).permissions, { contents: "write" });
  });

  test("bad ids, repository and keys are refused without echoing the key", () => {
    const refused = (over: Partial<TokenProviderOptions>): PublishError => {
      try {
        provider(over);
      } catch (e) {
        assert.ok(e instanceof PublishError);
        return e;
      }
      assert.fail("expected a refusal");
    };
    assert.equal(refused({ appId: "abc" }).code, "TOKEN_CONFIG");
    assert.equal(refused({ installationId: "1/../2" }).code, "TOKEN_CONFIG");
    assert.equal(refused({ repository: "just-a-name" }).code, "TOKEN_CONFIG");
    assert.equal(refused({ repository: "a/b/c" }).code, "TOKEN_CONFIG");
    const garbage = refused({ privateKey: "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----" });
    assert.equal(garbage.code, "TOKEN_CONFIG");
    assert.equal(garbage.message.includes("not a key"), false);
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    assert.equal(refused({ privateKey: ec }).code, "TOKEN_CONFIG");
    const small = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    assert.equal(refused({ privateKey: small }).code, "TOKEN_CONFIG");
  });
});
