import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRedactor } from "../adapters/agent/redact.ts";
import { CUT_MARKER, CUT_NO_LINE_MARKER, FINDINGS_MAX_BYTES, RAW_LOG_MAX_BYTES, boundLog, tailBytes } from "./bound.ts";
import { classifySetupFailure } from "./setup.ts";
import type { ClassifySetupInput, SetupRunRequest, SetupRunResult } from "./setup.ts";

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const CMDS = [["pnpm", "install", "--frozen-lockfile"], ["make", "generate"]] as const;
const none = (t: string): string => t;

/** A runner and a clock: sleeping moves the clock, nothing waits for real. */
function world(answer: (req: SetupRunRequest, now: number) => SetupRunResult | Error) {
  const calls: { sha: string; commands: readonly (readonly string[])[]; at: number }[] = [];
  const sleeps: number[] = [];
  let now = 0;
  const input = (o: Partial<ClassifySetupInput> = {}): ClassifySetupInput => ({
    baseSha: BASE, headSha: HEAD, commands: CMDS, setupInfraRetries: 5, redact: none,
    runSetup: async (req) => {
      calls.push({ sha: req.sha, commands: req.commands, at: now });
      const r = answer(req, now);
      if (r instanceof Error) throw r;
      return r;
    },
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    ...o,
  });
  return { input, calls, sleeps };
}
const pass: SetupRunResult = { passed: true, logTail: "" };
const fail = (log: string): SetupRunResult => ({ passed: false, logTail: log });

test("a registry down for 2 minutes takes the infra path, never env or BLOCKED, with no real waiting", async () => {
  const w = world((req, now) => (req.sha === BASE && now < 120_000 ? fail("ETIMEDOUT registry") : pass));
  const r = await classifySetupFailure(w.input());
  assert.equal(r.class, "infra");
  assert.equal(r.class === "infra" && r.rerunHead, true);
  assert.deepEqual(w.sleeps, [10_000, 20_000, 40_000, 80_000]);
  assert.deepEqual(w.calls.map((c) => [c.sha, c.at]), [[BASE, 0], [BASE, 10_000], [BASE, 30_000], [BASE, 70_000], [BASE, 150_000]]);
});

test("an outage that outlasts setup_infra_retries is env, after exactly that many retries", async () => {
  const w = world(() => fail("still down"));
  const r = await classifySetupFailure(w.input({ setupInfraRetries: 3 }));
  assert.equal(r.class, "env");
  assert.equal(r.class === "env" && r.setupRetries, 3);
  assert.deepEqual(w.sleeps, [10_000, 20_000, 40_000]);
  assert.equal(w.calls.length, 4);
});

test("budget 0: a failing base is env at once, without a sleep", async () => {
  const w = world(() => fail("x"));
  const r = await classifySetupFailure(w.input({ setupInfraRetries: 0 }));
  assert.equal(r.class, "env");
  assert.deepEqual(w.sleeps, []);
  assert.equal(w.calls.length, 1);
});

test("an agent that bumps a version that does not exist gets the setup log as findings", async () => {
  const w = world((req) => (req.sha === BASE ? pass : fail("npm ERR! 404 Not Found - left-pad@99.0.0")));
  const r = await classifySetupFailure(w.input());
  assert.equal(r.class, "agent");
  assert.match(r.class === "agent" ? r.findings : "", /404 Not Found - left-pad@99\.0\.0/);
  assert.deepEqual(w.calls.map((c) => c.sha), [BASE, HEAD], "base once, then the head once");
  assert.deepEqual(w.sleeps, []);
});

test("it reruns exactly the failed command sequence, each time", async () => {
  const w = world((req) => (req.sha === BASE ? pass : fail("x")));
  await classifySetupFailure(w.input());
  assert.deepEqual(w.calls.map((c) => c.commands), [CMDS, CMDS]);
});

test("the message is never read: an agent-looking message with a failing base is still env, an infra-looking one on a passing base is still agent", async () => {
  const a = world(() => fail("404 Not Found - no such version"));
  assert.equal((await classifySetupWith(a)).class, "env");
  const b = world((req) => (req.sha === BASE ? pass : fail("ECONNRESET registry.npmjs.org")));
  assert.equal((await classifySetupWith(b)).class, "agent");
});
async function classifySetupWith(w: ReturnType<typeof world>, o: Partial<ClassifySetupInput> = {}) {
  return await classifySetupFailure(w.input({ setupInfraRetries: 1, ...o }));
}

test("a head that passes on the rerun was a transient infra failure: nothing left to run", async () => {
  const w = world(() => pass);
  const r = await classifySetupFailure(w.input());
  assert.deepEqual(r, { class: "infra", rerunHead: false, setupRetries: 0, baseRuns: 1, headRuns: 1 });
});

test("head equals base: only (1) and (2); a passing base is infra and the head still has to run", async () => {
  const w = world(() => pass);
  const r = await classifySetupFailure(w.input({ headSha: BASE }));
  assert.deepEqual(r, { class: "infra", rerunHead: true, setupRetries: 0, baseRuns: 1, headRuns: 0 });
  assert.deepEqual(w.calls.map((c) => c.sha), [BASE]);
  const f = world(() => fail("x"));
  assert.equal((await classifySetupFailure(f.input({ headSha: BASE, setupInfraRetries: 1 }))).class, "env");
});

test("a docker fault on the base counts as a failed try; a bug is not swallowed; an error on the head is rethrown", async () => {
  let n = 0;
  const w = world((req) => (req.sha === BASE ? (n++ < 2 ? new Error("docker went away") : pass) : pass));
  const r = await classifySetupFailure(w.input());
  assert.equal(r.class, "infra");
  assert.equal(r.class === "infra" && r.setupRetries, 2);
  await assert.rejects(classifySetupFailure(world(() => new TypeError("bug")).input()), TypeError);
  await assert.rejects(classifySetupFailure(world((req) => (req.sha === BASE ? pass : new Error("docker went away"))).input()), /docker went away/);
});

test("input is checked", async () => {
  const w = world(() => pass);
  await assert.rejects(classifySetupFailure(w.input({ setupInfraRetries: -1 })), RangeError);
  await assert.rejects(classifySetupFailure(w.input({ setupInfraRetries: 1.5 })), RangeError);
  await assert.rejects(classifySetupFailure(w.input({ commands: [] })), RangeError);
  assert.equal(w.calls.length, 0);
});

const headFails = (log: string) => world((req) => (req.sha === BASE ? pass : fail(log)));

test("findings are bounded in bytes whatever the log size", async () => {
  const w = headFails("xxxxxxxxx\n".repeat(500 * 1024));
  const r = await classifySetupFailure(w.input());
  assert.equal(r.class === "agent" && Buffer.byteLength(r.findings), 16384);
});

test("the bound counts bytes: a multibyte log at the limit is cut on a character, one byte over is cut", () => {
  const e = "é";
  assert.equal(Buffer.byteLength(tailBytes(e.repeat(10), 20)), 20);
  assert.equal(tailBytes(e.repeat(10), 20), e.repeat(10));
  const cut = tailBytes(e.repeat(10), 19);
  assert.equal(Buffer.byteLength(cut), 18);
  assert.equal(cut, e.repeat(9));
  assert.ok(!cut.includes("\ufffd"));
  const r = tailBytes("é".repeat(FINDINGS_MAX_BYTES), FINDINGS_MAX_BYTES);
  assert.ok(r.length < Buffer.byteLength(r), "fewer characters than bytes");
});

test("the tail is kept: the end of a setup log holds the error", async () => {
  const r = await classifySetupFailure(headFails("noise\n".repeat(100_000) + "FATAL at the end").input());
  assert.ok(r.class === "agent" && r.findings.endsWith("FATAL at the end"));
});

test("secrets are redacted: raw, base64, cut at the start, cut at the end, and in the env detail", async () => {
  const secret = "ghp_AbCdEf0123456789SecretTokenValueXYZ";
  const redact = makeRedactor({ GITHUB_TOKEN: secret });
  const b64 = Buffer.from(secret).toString("base64");
  const log = [`raw ${secret}`, `b64 ${b64}`, `cut-start ${secret.slice(8)}`, `cut-end ${secret.slice(0, -8)}`].join("\n");
  const r = await classifySetupFailure(headFails(log).input({ redact }));
  assert.ok(r.class === "agent");
  for (const piece of [secret, b64, secret.slice(8), secret.slice(0, -8)]) assert.ok(!r.findings.includes(piece), piece);
  assert.match(r.findings, /\[redacted\]/);
  const e = await classifySetupFailure(world(() => fail(log)).input({ redact, setupInfraRetries: 0 }));
  assert.ok(e.class === "env" && !e.detail.includes(secret) && !e.detail.includes(b64));
});

test("what a terminal or a reader would hide is removed: ANSI, C0, C1, bidi, zero-width, separators", async () => {
  const r = await classifySetupFailure(headFails("a\u001b[2Jb\u0000c\u2028d\ne\tf\u0008g\u000bh\u001fi\u007fj\u2029k l~m").input());
  assert.ok(r.class === "agent");
  assert.equal(r.findings, "ab" + "cd\ne\tfghijk l~m");
  const rev = await classifySetupFailure(headFails("a\u009b31mb\u202eevil\u200b\u0085x").input());
  assert.ok(rev.class === "agent");
  assert.equal(rev.findings, "a31mbevilx");
});

test("a secret split by a zero-width character, a bidi mark or a C1 control is still redacted (sanitize runs before redact)", async () => {
  const secret = "ghp_AbCdEf0123456789SecretTokenValueXYZ";
  const redact = makeRedactor({ GITHUB_TOKEN: secret });
  for (const hidden of ["\u200b", "\u202e", "\u0085", "\u009b", "\u001b[0m"]) {
    const log = `leak ${secret.slice(0, 15)}${hidden}${secret.slice(15)} end`;
    const r = await classifySetupFailure(headFails(log).input({ redact }));
    assert.ok(r.class === "agent");
    assert.ok(!r.findings.includes(secret.slice(0, 15)) && !r.findings.includes(secret.slice(15)), JSON.stringify(hidden));
  }
});

const TOKEN = "ghp_AbCdEf0123456789SecretTokenValueXYZ";
const tokenRedact = makeRedactor({ GITHUB_TOKEN: TOKEN });

test("a raw cut inside a secret: no end of it is shown, at 1, 6, 10 and 19 kept bytes, with a zero-width tail after it", () => {
  for (const keep of [1, 6, 10, 19]) {
    const tail = TOKEN.slice(-keep);
    const zw = "\u200b".repeat(40);
    const alone = `earlier line\n${TOKEN}${zw}`;
    const out = boundLog(alone, tokenRedact, keep + Buffer.byteLength(zw));
    assert.ok(!out.includes(tail), `alone, ${keep}: ${out}`);
    assert.ok(out.includes("[log cut"), "the cut is said");
    const more = `earlier line\n${TOKEN}${zw}\nnext line`;
    const out2 = boundLog(more, tokenRedact, keep + Buffer.byteLength(zw) + 10);
    assert.ok(!out2.includes(tail) && out2.endsWith("next line"), `with a following line, ${keep}: ${out2}`);
  }
});

test("no line break in the kept part: all of it goes, and the marker says so", () => {
  const out = boundLog("x".repeat(100), none, 50);
  assert.equal(out, CUT_NO_LINE_MARKER);
  for (const br of ["\r", "\u0085", "\u2028", "\u2029"]) assert.ok(boundLog(`${"x".repeat(60)}${br}tail`, none, 20).endsWith("tail"), JSON.stringify(br));
  assert.equal(boundLog("short", none, 50), "short", "an uncut log is untouched");
  assert.equal(boundLog("x".repeat(50), none, 50), "x".repeat(50), "exactly the limit is not a cut");
});

test("a cut inside a PEM block drops through its END line; a whole block stays for the redactor", () => {
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nKgwggSkAgEAAoIBAQC7VJTUt9Us8cKj\n";
  const cutInside = `line one\n${body}-----END PRIVATE KEY-----\nafter`;
  const out = boundLog(cutInside, none, Buffer.byteLength(`${body.slice(10)}-----END PRIVATE KEY-----\nafter`));
  assert.ok(!out.includes("Kgwgg") && !out.includes("END PRIVATE KEY") && out.endsWith("after"), out);
  const whole = `-----BEGIN PRIVATE KEY-----\n${body}-----END PRIVATE KEY-----\nafter`;
  const kept = boundLog(`junk\n${whole}`, none, Buffer.byteLength(whole) + 1);
  assert.ok(kept.includes("-----BEGIN PRIVATE KEY-----") && kept.includes("Kgwgg"), "BEGIN kept: not an orphan END");
  const two = `cutline\nrest of key\n-----END RSA PRIVATE KEY-----\n-----END PRIVATE KEY-----\nafter`;
  assert.equal(boundLog(`z\n${two}`, none, Buffer.byteLength(two)), CUT_MARKER + "after");
});

test("the line break itself goes with the cut line, and a later complete block is not touched by an earlier orphan END", () => {
  assert.equal(boundLog("zzz\nabc\ndef", none, 8), `${CUT_MARKER}abc\ndef`);
  const later = "-----BEGIN PRIVATE KEY-----\nb\n-----END PRIVATE KEY-----";
  const raw = `zz\nrest\n-----END RSA PRIVATE KEY-----\nmid\n${later}\nafter`;
  assert.equal(boundLog(`q\n${raw}`, none, Buffer.byteLength(raw)), `${CUT_MARKER}mid\n${later}\nafter`);
});

test("a multibyte character on the cut is never split or turned into a replacement character", () => {
  const raw = `é${"\n"}ab\ncd`;
  for (let max = 3; max <= 6; max++) {
    const out = boundLog(`ééééé\nline two\n${raw}`, none, max + 6);
    assert.ok(!out.includes("\ufffd"), String(max));
  }
  const out = boundLog("é".repeat(40) + "\nok", none, 3 + 1);
  assert.ok(!out.includes("\ufffd"));
});

test("the cut keeps the raw cap of a real size: 5 MiB in, the end of the log out", () => {
  assert.equal(RAW_LOG_MAX_BYTES, 1024 * 1024);
  const out = boundLog(`${"noise\n".repeat(900_000)}FATAL end`, none);
  assert.ok(out.endsWith("FATAL end") && Buffer.byteLength(out) <= 16384);
});
