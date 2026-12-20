import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { makeRedactor } from "../git/env.ts";
import { gitAuthEnv, makeTokenRedactor } from "./auth-env.ts";
import { PublishError } from "./errors.ts";
import { fakeAppToken } from "./fixtures/app-token.ts";
import { createTokenProvider } from "./token.ts";

const LIMIT = 4096;
const URL_ = "https://github.com/acme/widgets.git";
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();

function providerOf(token: string) {
  const now = new Date("2026-12-20T00:00:00Z");
  const body = { token, expires_at: "2026-12-20T01:00:00Z", permissions: { contents: "write", metadata: "read" }, repository_selection: "selected", repositories: [{ full_name: "acme/widgets" }] };
  return createTokenProvider({ appId: "1234567", privateKey: pem, installationId: "678", repository: "acme/widgets", clock: () => now, fetch: async () => new Response(JSON.stringify(body), { status: 201 }) });
}

describe("GitHub App token format of October 2026 (#110)", () => {
  test("the provider and gitAuthEnv take about 520 characters, and every length up to the limit", async () => {
    for (const n of [512, 513, 520, 1200, LIMIT - 1, LIMIT]) {
      const token = fakeAppToken(n);
      assert.equal(token.length, n);
      assert.equal((await providerOf(token).getToken()).token, token, `${n} characters`);
      const value = gitAuthEnv(URL_, token)["GIT_CONFIG_VALUE_0"] ?? "";
      assert.equal(Buffer.from(value.replace("Authorization: Basic ", ""), "base64").toString(), `x-access-token:${token}`);
    }
  });

  test("the lower limit: 8 and 9 characters are a token, 7 are not", async () => {
    for (const token of ["aB3dE5gH", "aB3dE5gH7"]) {
      assert.equal((await providerOf(token).getToken()).token, token);
      assert.equal(gitAuthEnv(URL_, token)["KILN_PUSH_TOKEN"], token);
    }
    await assert.rejects(providerOf("aB3dE5g").getToken(), (e: unknown) => e instanceof PublishError && e.code === "TOKEN_MALFORMED");
    assert.throws(() => gitAuthEnv(URL_, "aB3dE5g"), (e: unknown) => e instanceof PublishError && e.code === "INVALID_ARGUMENT");
  });

  test("one character above the limit is refused in both places, and the error does not carry the token", async () => {
    const token = fakeAppToken(LIMIT + 1);
    const clean = (e: unknown): boolean => e instanceof PublishError && !`${e.message}${e.stack}${JSON.stringify(e)}`.includes(token.slice(0, 40));
    await assert.rejects(providerOf(token).getToken(), (e: unknown) => clean(e) && (e as PublishError).code === "TOKEN_MALFORMED");
    assert.throws(() => gitAuthEnv(URL_, token), (e: unknown) => clean(e) && (e as PublishError).code === "INVALID_ARGUMENT");
  });

  test("both redactors mask the long token: bare, percent-encoded, in the header and as base64", () => {
    const token = fakeAppToken();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    const forms = [token, encodeURIComponent(token), basic, `Authorization: Basic ${basic}`, Buffer.from(token).toString("base64")];
    for (const redact of [makeTokenRedactor(token), makeRedactor(gitAuthEnv(URL_, token))]) {
      for (const f of forms) {
        const out = redact(`fatal: remote said [${f}] bye`);
        for (let i = 0; i + 24 <= f.length; i += 24) assert.equal(out.includes(f.slice(i, i + 24)), false, `part ${i} of a form is left`);
        assert.ok(out.includes("***"));
      }
    }
  });

  test("a message that git cut inside the token, at any place, shows at most 7 characters of any form of it", () => {
    for (const token of [fakeAppToken(), `KILNFAKETOKEN_${"aB3dE5gH7jK9mN1pQ3sT5vX7zA9cE1fG"}`]) {
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
      for (const redact of [makeTokenRedactor(token), makeRedactor(gitAuthEnv(URL_, token))]) {
        for (const form of [token, encodeURIComponent(token), basic, Buffer.from(token).toString("base64")]) {
          for (let n = 8; n < form.length; n++) {
            for (const end of ["", "\nfatal: the end", "\r\n"]) {
              const out = redact(`remote: nope ${form.slice(0, n)}${end}`);
              assert.ok(out.startsWith("remote: nope ***") && out.endsWith(end), `cut after ${n} characters: the rest of the message stays`);
              const left = out.slice("remote: nope ***".length, out.length - end.length);
              assert.ok(left.length < 8, `cut after ${n} characters leaves ${left.length}`);
            }
          }
        }
        const twice = redact(`starts with ${token.slice(0, 8)} and was ${token.slice(0, 12)}`);
        assert.equal(twice, `starts with ${token.slice(0, 8)} and was ***`, "an earlier harmless start does not hide the cut one");
        assert.equal(redact("fatal: repository not found\nhint: try again"), "fatal: repository not found\nhint: try again");
      }
    }
  });

  test("parts of a token are masked wherever they stand: text after the cut, a lost start, a split over lines", () => {
    const token = fakeAppToken();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    for (const redact of [makeTokenRedactor(token), makeRedactor(gitAuthEnv(URL_, token))]) {
      for (const form of [token, basic]) {
        const part = form.slice(100, 400);
        for (const text of [`'${form.slice(0, 300)}' is bad`, `${form.slice(0, 300)}... [truncated]`, `...${form.slice(-300)} end`, `remote: ${form.slice(0, 200)}\nremote: ${form.slice(200)}\n`, `a ${part} b ${part} c`]) {
          const out = redact(text);
          for (let i = 0; i + 16 <= form.length; i++) assert.equal(out.includes(form.slice(i, i + 16)), false, `${text.slice(0, 12)}: part at ${i}`);
        }
        assert.equal(redact(`a ${part} b ${part} c`), "a *** b *** c", "the text around a part stays");
      }
    }
  });

  test("the bounds: 8 characters at the end of a line, 16 elsewhere, and not one less", () => {
    const token = `${fakeAppToken(500)}_the-End-0987654321`; // a tail that stands nowhere else in the token
    const inner = (n: number): string => token.slice(200, 200 + n);
    for (const redact of [makeTokenRedactor(token), makeRedactor(gitAuthEnv(URL_, token))]) {
      assert.equal(redact(`x ${token.slice(0, 7)}`), `x ${token.slice(0, 7)}`);
      assert.equal(redact(`x ${token.slice(0, 8)}`), "x ***");
      assert.equal(redact(`x ${inner(15)} y`), `x ${inner(15)} y`);
      assert.equal(redact(`x ${inner(16)} y`), "x *** y");
      assert.equal(redact(`x ${token.slice(-16)} y`), "x *** y", "the last 16 characters");
      assert.equal(redact(inner(16)), "***", "nothing around it");
    }
  });

  test("a secret that stands alone in a KILN_ variable, with no header beside it, is masked in part too", () => {
    const token = fakeAppToken();
    const redact = makeRedactor({ KILN_SOMETHING: token });
    assert.equal(redact(`x ${token.slice(0, 12)}\nremote: ${token.slice(100, 300)} y`), "x ***\nremote: *** y");
  });

  test("ordinary messages stay: header words, URLs, shas, paths", () => {
    const token = fakeAppToken();
    for (const redact of [makeTokenRedactor(token), makeRedactor(gitAuthEnv(URL_, token))]) {
      for (const text of ["Authorization: Basic, is not supported here", "Authorization: Bad", "fatal: unable to access https://github.com/acme/widgets.git/", `sha ${"0a1b2c3d4e".repeat(4)}`, "/Users/x/.kiln/projects/p/repos/engine.git", "ghs_ token is expired"]) {
        assert.equal(redact(text), text);
      }
      assert.equal(redact("Authorization: Bearer abc123"), "Authorization: Bearer ***");
    }
    const git = makeRedactor(gitAuthEnv(URL_, token));
    assert.equal(git("at https://user:pass@github.com/a and ssh://git@host/b"), "at https://***@github.com/a and ssh://***@host/b");
  });

  test("a message of 64 KiB without a blank takes no more than 2 s of CPU (it took 11 s)", () => {
    const token = fakeAppToken(LIMIT);
    const text = "aB3dE5gH7jK9mN1p_Q2rS4tU6".repeat(2700).slice(0, 65_536);
    const started = process.cpuUsage().user;
    assert.equal(makeRedactor(gitAuthEnv(URL_, token))(text), text);
    assert.ok(process.cpuUsage().user - started < 2_000_000);
  });

  test("names, dates and commands of the per-call env are masked whole, never in part, so messages stay readable", () => {
    const env = { GIT_AUTHOR_NAME: "Kiln Engine of the project", GIT_COMMITTER_DATE: "2026-12-20T10:00:00Z", GIT_SSH_COMMAND: "/usr/bin/ssh -o BatchMode=yes", GIT_ASKPASS: "/opt/kiln/bin/askpass-helper", ...gitAuthEnv("https://git.example.com/a/b.git", "aB3dE5gH") };
    const redact = makeRedactor(env);
    for (const text of ["author Kiln Engine of the", "date 2026-12-20T10:00", "cannot run /usr/bin/ssh -o BatchMode", "no /opt/kiln/bin/askpass", "key http.https://git.example.com/"]) assert.equal(redact(text), text);
    assert.equal(redact(`by ${env.GIT_AUTHOR_NAME}.`), "by ***.");
  });

  test("masking a cut token does not slow down on a hostile message", () => {
    const token = fakeAppToken(LIMIT);
    const redact = makeTokenRedactor(token);
    const started = process.cpuUsage().user;
    for (const unit of [token.slice(0, 8), `${token.slice(0, 8)}\n`, token.slice(0, 2000)]) redact(unit.repeat(Math.ceil(65_536 / unit.length)));
    assert.ok(process.cpuUsage().user - started < 5_000_000, "more than 5 s of CPU for 3 messages of 64 KiB");
  });
});
