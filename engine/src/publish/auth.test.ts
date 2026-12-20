import { after, afterEach, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { Store } from "../store/index.ts";
import { gitAuthEnv, makeTokenRedactor, tokenOrigin } from "./auth-env.ts";
import { fakeAppToken } from "./fixtures/app-token.ts";
import { CLEAN } from "./fixtures/refs.ts";
import { PublishError } from "./errors.ts";
import type { TokenProvider } from "./token.ts";
import { pushBranch, type PushRequest } from "./push.ts";

// Not a real token shape: the scanner and push protection must have nothing to find in this file.
const TOKEN = "KILNFAKETOKEN_aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG";
const BASIC = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
const REF = "refs/heads/kiln/T-1";

const dirs: string[] = [];
const servers: Server[] = [];
const stores: Store[] = [];
const origPath = process.env["PATH"];
after(async () => {
  for (const s of stores) s.close();
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  await cleanup(...dirs);
});
afterEach(() => {
  process.env["PATH"] = origPath;
});

let certDir = "";
let certPem = "";
let keyPem = "";
let caFile = "";
before(async () => {
  // A throwaway self-signed certificate for 127.0.0.1, made here and trusted only through caFile.
  certDir = await tmp();
  dirs.push(certDir);
  const conf = join(certDir, "c.cnf");
  writeFileSync(conf, "[req]\ndistinguished_name=dn\nx509_extensions=v3\nprompt=no\n[dn]\nCN=127.0.0.1\n[v3]\nsubjectAltName=IP:127.0.0.1\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", conf, "-keyout", join(certDir, "k.pem"), "-out", join(certDir, "c.pem")], { stdio: "ignore", env: { PATH: origPath ?? "" } });
  certPem = readFileSync(join(certDir, "c.pem"), "utf8");
  keyPem = readFileSync(join(certDir, "k.pem"), "utf8");
  caFile = join(certDir, "c.pem");
});

const pkt = (s: string): string => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;

interface Fake {
  url: string;
  origin: string;
  requests: { url: string; authorization: string | undefined }[];
}

/** A "git server" that answers every advertisement with a protocol error that quotes the secrets back. */
interface Gate {
  /** Answer with `status` unless this returns true for the Authorization header. */
  accept: (authorization: string | undefined) => boolean;
  status: number;
}

async function fakeGit(echo: string, redirectTo?: string, gate?: Gate): Promise<Fake> {
  const requests: Fake["requests"] = [];
  const server = createServer({ key: keyPem, cert: certPem }, (req, res) => {
    requests.push({ url: req.url ?? "", authorization: req.headers["authorization"] });
    if (redirectTo) {
      res.writeHead(302, { location: `${redirectTo}${req.url}`, connection: "close" });
      res.end();
      return;
    }
    if (gate && !gate.accept(req.headers["authorization"])) {
      res.writeHead(gate.status, { connection: "close" });
      res.end();
      return;
    }
    const service = /service=(git-[a-z-]+)/.exec(req.url ?? "")?.[1] ?? "git-upload-pack";
    res.writeHead(200, { "content-type": `application/x-${service}-advertisement`, connection: "close" });
    res.end(pkt(`# service=${service}\n`) + "0000" + pkt(`ERR ${echo}\n`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `${origin}/acme/widgets.git`, origin, requests };
}

describe("gitAuthEnv", () => {
  test("scopes one Basic header to the origin and passes the token only in env", () => {
    const env = gitAuthEnv("https://github.com/acme/widgets.git", TOKEN);
    assert.equal(env["GIT_CONFIG_COUNT"], "1");
    assert.equal(env["GIT_CONFIG_KEY_0"], "http.https://github.com/.extraHeader");
    assert.equal(env["GIT_CONFIG_VALUE_0"], `Authorization: Basic ${BASIC}`);
  });

  test("refuses plain http except localhost, credentials in the URL, and odd tokens", () => {
    for (const url of ["http://github.com/a/b.git", "http://localhost.evil.com/a", "ssh://git@github.com/a/b", "/local/path", "https://u:p@github.com/a"]) {
      assert.throws(() => gitAuthEnv(url, TOKEN), (e: unknown) => e instanceof PublishError, url);
    }
    assert.equal(tokenOrigin("http://localhost:8080/x"), "http://localhost:8080");
    assert.equal(tokenOrigin("https://github.com/a/b.git"), "https://github.com");
    for (const t of ["", "short", "has space in it 1234", "line\nbreak12345"]) {
      assert.throws(() => gitAuthEnv("https://github.com/a/b.git", t), (e: unknown) => e instanceof PublishError);
    }
  });
});

describe("makeTokenRedactor", () => {
  test("masks the bare token, its base64 forms at every alignment, the header and the percent-encoded form", () => {
    const redact = makeTokenRedactor(TOKEN);
    const forms = [
      TOKEN, BASIC, `Authorization: Basic ${BASIC}`, encodeURIComponent(TOKEN),
      Buffer.from(TOKEN).toString("base64"),
      Buffer.from(` ${TOKEN}`).toString("base64").slice(2),
      Buffer.from(`  ${TOKEN}`).toString("base64").slice(3),
      Buffer.from(`x-access-token:${TOKEN}`).toString("base64url"),
    ];
    for (const f of forms) {
      const out = redact(`fatal: remote said [${f}] bye`);
      assert.equal(out.includes(f), false, `leaked ${f.slice(0, 12)}...`);
      assert.ok(out.includes("***"));
    }
  });
});

describe("token reaches git only through the per-call env", () => {
  async function setup(remoteUrl: string, env: Record<string, string> | undefined): Promise<PushRequest & { store: Store }> {
    const root = await tmp();
    dirs.push(root);
    const git = await initBare(join(root, "engine.git"));
    const base = await commitFiles(git, { a: "1" }, { branch: "main" });
    const head = await commitFiles(git, { a: "2" }, { parent: base });
    const store = Store.open(join(root, "s.sqlite"), { clock: () => new Date() });
    stores.push(store);
    return { project: "p", engineGit: git, remoteUrl, ref: REF, head, base, scanner: CLEAN, token: TOKEN, caFile, ...(env ? { env } : {}), store };
  }

  test("git sends the scoped header; no argument carries the token; errors, stack and JSON carry no trace of it", async () => {
    const fake = await fakeGit(`nope ${TOKEN} ${BASIC} Authorization: Basic ${BASIC}`);
    const req = await setup(fake.url, gitAuthEnv(fake.url, TOKEN));

    // A shim in front of git records every argument it is started with.
    const shimDir = await tmp();
    dirs.push(shimDir);
    const log = join(shimDir, "argv.log");
    const realGit = execFileSync("which", ["git"], { env: { PATH: origPath ?? "" } }).toString().trim();
    const shim = join(shimDir, "git");
    writeFileSync(shim, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\nexec '${realGit}' "$@"\n`);
    chmodSync(shim, 0o755);
    process.env["PATH"] = `${shimDir}:${origPath}`;

    let err: unknown;
    try {
      await pushBranch(req.store, "t", req);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof PublishError, String(err));
    assert.equal(err.code, "PUSH_FAILED");

    assert.ok(fake.requests.length >= 1);
    for (const r of fake.requests) assert.equal(r.authorization, `Basic ${BASIC}`, "the scoped header reached the server");

    const argv = readFileSync(log, "utf8");
    assert.ok(argv.includes("ls-remote"), "the shim saw git run");
    for (const secret of [TOKEN, BASIC, "Authorization"]) assert.equal(argv.includes(secret), false, "argument leak");

    const everything = [err.message, err.stack ?? "", JSON.stringify(err), JSON.stringify(err.details), String(err)].join("\n");
    for (const secret of [TOKEN, BASIC, Buffer.from(TOKEN).toString("base64"), `Basic ${BASIC}`]) {
      assert.equal(everything.includes(secret), false, `error leak: ${secret.slice(0, 14)}...`);
    }
    assert.ok(everything.includes("***"), "git did echo the secrets, and they were masked");
  });

  test("real git sends a token of the new GitHub App length whole, and the error masks it (#110)", async () => {
    for (const length of [520, 4096]) {
      const token = fakeAppToken(length);
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
      const fake = await fakeGit(`nope ${token} ${basic}`);
      const req = await setup(fake.url, gitAuthEnv(fake.url, token));
      const err = await pushBranch(req.store, "t", { ...req, token }).then(() => undefined, (e: unknown) => e);
      assert.ok(err instanceof PublishError, String(err));
      assert.ok(fake.requests.length >= 1);
      for (const r of fake.requests) assert.equal(r.authorization, `Basic ${basic}`, `${length} characters reached the server`);
      const all = [err.message, err.stack ?? "", JSON.stringify(err), JSON.stringify(err.details)].join("\n");
      for (const secret of [token.slice(0, 30), token.slice(-30), basic.slice(0, 40)]) assert.equal(all.includes(secret), false, "error leak");
      assert.ok(all.includes("***"), "git did echo the secrets, and they were masked");
    }
  });

  test("a redirect to another origin is not followed and that origin never sees the header", async () => {
    const other = await fakeGit("other");
    const first = await fakeGit("unused", other.origin);
    const req = await setup(first.url, gitAuthEnv(first.url, TOKEN));
    await assert.rejects(pushBranch(req.store, "t", req), (e: unknown) => e instanceof PublishError);
    assert.ok(first.requests.length >= 1);
    assert.equal(other.requests.length, 0, "no request reached the redirect target");
  });

  test("another origin than the one the token was scoped to gets no header", async () => {
    const scoped = await fakeGit("scoped");
    const elsewhere = await fakeGit("elsewhere");
    const req = await setup(elsewhere.url, gitAuthEnv(scoped.url, TOKEN));
    await assert.rejects(pushBranch(req.store, "t", req), (e: unknown) => e instanceof PublishError);
    assert.ok(elsewhere.requests.length >= 1);
    for (const r of elsewhere.requests) assert.equal(r.authorization, undefined);
  });
});

describe("authentication and rate-limit answers from the remote", () => {
  const stage = async (url: string): Promise<PushRequest & { store: Store }> => {
    const root = await tmp();
    dirs.push(root);
    const git = await initBare(join(root, "engine.git"));
    const base = await commitFiles(git, { a: "1" }, { branch: "main" });
    const head = await commitFiles(git, { a: "2" }, { parent: base });
    const store = Store.open(join(root, "s.sqlite"), { clock: () => new Date() });
    stores.push(store);
    return { project: "p", engineGit: git, remoteUrl: url, ref: REF, head, base, scanner: CLEAN, caFile, store };
  };
  const never = { accept: () => false };

  for (const status of [401, 403, 404]) {
    test(`HTTP ${status} is AUTH_FAILED and not retryable`, async () => {
      const fake = await fakeGit("x", undefined, { ...never, status });
      const req = await stage(fake.url);
      const e = await pushBranch(req.store, "t", req).catch((x: unknown) => x);
      assert.ok(e instanceof PublishError, String(e));
      assert.equal(e.code, "AUTH_FAILED");
      assert.equal(e.retryable, false);
    });
  }

  test("HTTP 429 is RATE_LIMITED and retryable", async () => {
    const fake = await fakeGit("x", undefined, { ...never, status: 429 });
    const req = await stage(fake.url);
    const e = await pushBranch(req.store, "t", req).catch((x: unknown) => x);
    assert.ok(e instanceof PublishError, String(e));
    assert.equal(e.code, "RATE_LIMITED");
    assert.equal(e.retryable, true);
  });

  function rotating(tokens: string[]): { provider: TokenProvider; calls: () => number; invalidated: () => number } {
    let i = 0;
    let calls = 0;
    let inv = 0;
    return {
      provider: {
        getToken: async () => {
          calls++;
          return { token: tokens[Math.min(i, tokens.length - 1)]!, expiresAt: new Date(Date.now() + 3_600_000) };
        },
        invalidate: () => {
          inv++;
          i++;
        },
      },
      calls: () => calls,
      invalidated: () => inv,
    };
  }
  const good = "KILNFAKETOKEN_good00000000000000000000000000000";
  const stale = "KILNFAKETOKEN_stale0000000000000000000000000000";
  const basic = (t: string): string => `Basic ${Buffer.from(`x-access-token:${t}`).toString("base64")}`;

  test("a refused token is invalidated and the call is retried once with a new one", async () => {
    const fake = await fakeGit("remote said no", undefined, { accept: (a) => a === basic(good), status: 401 });
    const req = await stage(fake.url);
    const r = rotating([stale, good]);
    const e = await pushBranch(req.store, "t", { ...req, tokenProvider: r.provider }).catch((x: unknown) => x);
    assert.ok(e instanceof PublishError, String(e));
    assert.equal(e.code, "PUSH_FAILED", "got past authentication; the fake server's own protocol error is what is left");
    assert.deepEqual(fake.requests.map((q) => q.authorization).filter((a, i, all) => all.indexOf(a) === i), [basic(stale), basic(good)]);
    assert.equal(r.calls(), 2);
    assert.equal(r.invalidated(), 1);
  });

  test("a token that stays refused is tried twice, invalidated, and then AUTH_FAILED, not retryable", async () => {
    const fake = await fakeGit("x", undefined, { ...never, status: 401 });
    const req = await stage(fake.url);
    const r = rotating([stale, "KILNFAKETOKEN_other0000000000000000000000000000"]);
    const e = await pushBranch(req.store, "t", { ...req, tokenProvider: r.provider }).catch((x: unknown) => x);
    assert.ok(e instanceof PublishError, String(e));
    assert.equal(e.code, "AUTH_FAILED");
    assert.equal(e.retryable, false);
    assert.equal(r.calls(), 2);
    assert.equal(r.invalidated(), 2);
  });

  test("env/token and a provider together are refused", async () => {
    const req = await stage("https://127.0.0.1:1/x.git");
    const r = rotating([good]);
    await assert.rejects(
      pushBranch(req.store, "t", { ...req, env: gitAuthEnv("https://127.0.0.1:1/x.git", good), tokenProvider: r.provider }),
      (e: unknown) => e instanceof PublishError && e.code === "INVALID_ARGUMENT",
    );
  });
});
