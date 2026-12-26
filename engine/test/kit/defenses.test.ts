import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findPlaceholders } from "../../../kit/templates/.kiln/lib/project-checks.mjs";
import { RULES, redactPath, scanText } from "../../../kit/templates/.kiln/lib/secret-scan.mjs";
import { writeVerified } from "../../../kit/templates/.kiln/lib/write-result.mjs";
import type { Project } from "./helpers.ts";
import { MIB, MIN_SAMPLE_MS, NOISE_FLOOR_MS, SMALL, STEP_SAMPLES, batchedCpuMs, cpuMs, growthRatios, repeatTo } from "./cpu-growth.ts";
import { runSuite } from "./cpu-growth-run.ts";
import { TEMPLATES, cleanEnv, configure, fakeSecrets, installKit, passingChecks, runVerify } from "./helpers.ts";

function withProject(fn: (p: Project) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const p = installKit();
    try {
      await fn(p);
    } finally {
      p.cleanup();
    }
  };
}

const node = (code: string): string[] => ["node", "-e", code];
function withV2(p: Project, commands: string[][]): void {
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V2 = { commands };
  configure(p, checks);
}

test("a CPU clock that stands still fails the batch within a second or two, with a message; it is never 'fast enough'", () => {
  const t0 = Date.now();
  assert.throws(() => batchedCpuMs(() => {}, () => 0), /the CPU clock does not measure this scan: 5000 repetitions/);
  let wall = 0;
  assert.throws(() => batchedCpuMs(() => {}, () => 0, () => (wall += 4000)), /the CPU clock does not measure this scan: 3 repetitions/);
  assert.ok(Date.now() - t0 < 2000, "the test itself must not wait");
  assert.equal(batchedCpuMs(() => {}, () => MIN_SAMPLE_MS), MIN_SAMPLE_MS, "a clock that moves ends the batch at once");
});

test("no rule can be made to backtrack: the CPU time of every adversarial input grows no faster than linearly from 64 KiB to 1 MiB", { timeout: 600000 }, async () => {
  assert.deepEqual(await runSuite("rules"), []);
});

// The measurement runs in a child process that the parent kills when one scan does not come back in STEP_LIMIT_MS. A rule
// that is really quadratic therefore ends the test as a failure within seconds, naming the input and the size (a run in
// this process could not be interrupted: the first version of PR 164 hung for 800 s on such a rule).
test("a rule that grows quadratically fails at the 16 KiB / 64 KiB probe and names the input; the run stops there", async () => {
  const bad = await runSuite("selftest-quadratic");
  assert.equal(bad.length, 1);
  assert.match(bad[0]!, /^selftest-quadratic: .* ms at 16384 bytes, .* ms at 65536 bytes \(.*x for 4x the size, over 12x: it grows too fast, stopped before the 1 MiB run\)$/);
});

test("a scan that does not return is killed after the step limit and counts as growing too fast, with its input and size", async () => {
  const bad = await runSuite("selftest-stuck", 1500);
  assert.deepEqual(bad, ["selftest-stuck: one scan at 65536 bytes: no result within 1500 ms, the child was killed: it grows too fast"]);
});

// The measure itself: a scan whose work grows as n^power is red, one that grows linearly is not.
// The load is sized in CPU time, not in additions: `smallMs` is what the 64 KiB scan costs on THIS host, so the small side
// is far above NOISE_FLOOR_MS on a fast host and on a slow one. (Issue #98: a fixed 5e7 additions took 25 ms at 1 MiB on a
// fast CI host, the 64 KiB side was lifted to the 1 ms floor, the ratio came out under 32 and the self-test read n^1.5 as
// "linear".) The large run then costs smallMs * 16^power: 48 ms for power 1, 192 ms for 1.5.
let sink = 0;
const burn = (steps: number): void => {
  let x = 0;
  for (let i = 0; i < steps; i++) x += i;
  sink += x;
};
function addsPerMs(): number {
  const n = 5e6;
  burn(n); // warm-up
  return n / Math.max(Math.min(...[1, 2, 3].map(() => cpuMs(() => burn(n)))), 0.05);
}
const SYNTHETIC_SMALL_MS = 3;
function syntheticScan(power: number, rate: number): (text: string) => void {
  const perUnit = (rate * SYNTHETIC_SMALL_MS) / Math.pow(SMALL, power);
  return (text) => burn(Math.pow(text.length, power) * perUnit);
}
const syntheticInput = (bytes: number): [string, string][] => [["synthetic", "x".repeat(bytes)]];

/** A load that is too small must fail the test loudly: it would be read as "linear". */
function assertLoadAboveFloor(scan: (text: string) => void, what: string): void {
  const small = Math.min(...[1, 2, 3].map(() => cpuMs(() => scan("x".repeat(SMALL)))));
  assert.ok(small >= 2 * NOISE_FLOOR_MS, `${what}: the 64 KiB scan costs ${small.toFixed(2)} ms of CPU, under 2x the noise floor of ${NOISE_FLOOR_MS} ms: the self-test load is too small to tell growth from noise on this host`);
}

test("the growth measure: linear work passes; n^1.4 (between the bound 32x and 2x the bound), n^1.5 and n^2 work are red", () => {
  const rate = addsPerMs();
  for (const power of [1, 1.4, 1.5, 2]) assertLoadAboveFloor(syntheticScan(power, rate), `n^${power}`);
  assert.deepEqual(growthRatios(syntheticScan(1, rate), syntheticInput), [], "linear work must pass");
  // 16^1.4 = 48x: over the bound of 32x and under 64x, so a bound that is doubled does not pass this test.
  for (const power of [1.4, 1.5]) {
    const bad = growthRatios(syntheticScan(power, rate), syntheticInput);
    assert.equal(bad.length, 1, `a rule with n^${power} work must be red`);
    assert.match(bad[0]!, /best of 15 each/, "a fail that reaches the 1 MiB run uses every sample");
  }
  // 16x for 4x the size: stops at the 16 KiB / 64 KiB step, without the 1 MiB run.
  const quad = growthRatios(syntheticScan(2, rate), syntheticInput);
  assert.equal(quad.length, 1, "a rule with n^2 work must be red");
  assert.match(quad[0]!, /stopped before the 1 MiB run/);
  assert.ok(Number.isFinite(sink));
});

// L86: a linear rule whose first 64 KiB scans meet a busy host (a neighbour on the same CPUs: 8x the CPU time, twice in a row on CI) is not red. A rule that is
// slow at every scan is: the n^2 synthetic above, and a rule that is slow at all STEP_SAMPLES scans here.
test("the growth measure: a linear rule whose first 64 KiB scans are slow because of the host passes; one that is slow at every sample is red", () => {
  const rate = addsPerMs();
  const base = syntheticScan(1, rate);
  const slowFirst = (n: number): ((text: string) => void) => {
    let seen = 0;
    return (text) => { if (text.length === SMALL && ++seen <= n) { for (let i = 0; i < 12; i++) base(text); return; } base(text); };
  };
  assert.deepEqual(growthRatios(slowFirst(4), syntheticInput), [], "four busy scans, then a quiet one: linear work passes");
  assert.ok(STEP_SAMPLES >= 5, "the number of samples that this test relies on");
  const bad = growthRatios(slowFirst(1000), syntheticInput);
  assert.equal(bad.length, 1, "slow at every sample: red");
  assert.match(bad[0]!, /ms at 16384 bytes, .* ms at 65536 bytes/);
  assert.ok(Number.isFinite(sink));
});

test("the scanner's private key rule is linear on the input that hung the regex", async () => {
  assert.deepEqual(await runSuite("pem"), []);
});

test("redactPath is linear on adversarial paths too", async () => {
  assert.deepEqual(await runSuite("redact-path"), []);
});

test("every rule still finds a key that follows its own near-miss text", () => {
  for (const [rule, secret] of Object.entries(fakeSecrets())) {
    const text = `${secret.slice(0, -1)}!\n${repeatTo("a: ", 5000)}\n${secret}\n`;
    assert.ok(scanText(text).some((f) => f.rule === rule), rule);
  }
  assert.ok(RULES.length >= 17);
});

// 3. Placeholders.
test("placeholders with one repeated character, and the GitHub token placeholder URL, are not findings", () => {
  const same = (prefix: string, n: number, ch = "x"): string => `${prefix}${ch.repeat(n)}`;
  for (const text of [
    same("sk_" + "test_", 28), same("sk_" + "live_", 30), same("wh" + "sec_", 30), same("gh" + "p_", 36, "0"), same("npm" + "_", 36),
    same("sk-" + "ant-", 30, "X"), same("AK" + "IA", 16, "A"), `https://token:x-oauth-basic@github.com/owner/repo.git`,
  ]) assert.deepEqual(scanText(text), [], text);
  assert.equal(scanText(`https://x-access-token:${"Zq9xK2mP7wLr"}@github.com`).length, 1, "a real password for that user is a finding");
});

// 2. Defenses.
test("verify.json that does not read back as written is an error (overwritten, truncated, replaced)", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln write "));
  try {
    const io = { writeFileSync, renameSync, readFileSync: readFileSync as never };
    const result = { passed: true, tiers: [{ tier: "V1", status: "pass" }] };
    writeVerified(dir, result, io);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "verify.json"), "utf8")), result);
    const overwritten = { ...io, readFileSync: () => JSON.stringify({ passed: false, tiers: [] }) };
    assert.throws(() => writeVerified(dir, result, overwritten as never), /read back differently/);
    const truncated = { ...io, writeFileSync: (path: string, data: string) => writeFileSync(path, data.slice(0, data.length >> 1)) };
    assert.throws(() => writeVerified(dir, result, truncated), /read back differently/);
    const sameText = { ...io, readFileSync: (path: string, enc: "utf8") => readFileSync(path, enc).replace("true", "true ") };
    assert.throws(() => writeVerified(dir, result, sameText as never), /read back differently/, "even a one-byte difference");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The condition is that the group of the command was killed once the command exited: the background process (which
// would live 10 minutes) is gone a few seconds after its parent exited. A verify that does not kill it fails here, within
// KILL_SEEN_MS, with an assertion that says what was still alive (L144), not after a long hang guard.
const BG_LIFETIME_MS = 600_000;
const PIDFILE_WAIT_MS = 60_000; // start-up of verify and node on a loaded machine: waited for by condition
const KILL_SEEN_MS = 10_000; // after the pid file exists, the parent exits and verify kills the group at once
const VERIFY_EXIT_MS = 30_000;

const waitFor = async (what: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!what() && Date.now() < deadline) await new Promise((res) => setTimeout(res, 25));
  return what();
};

test("a background process that holds stdout does not hang the tier and is killed", withProject(async (p) => {
  const pidFile = join(p.root, ".cache", "bg.pid");
  mkdirSync(join(p.root, ".cache"));
  const spawnBg = `const { spawn } = require("child_process"); const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${BG_LIFETIME_MS})"], { stdio: ["ignore", "inherit", "inherit"] }); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref(); process.exit(0)`;
  withV2(p, [node(spawnBg)]);
  const verify = spawn(join(p.root, "scripts", "verify"), [], { cwd: p.root, env: cleanEnv(p), stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  verify.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
  verify.stdout.resume();
  let exit: { status: number | null; signal: string | null } | undefined;
  verify.on("close", (status, signal) => { exit = { status, signal }; });
  let pid = 0;
  try {
    assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", PIDFILE_WAIT_MS), `the background process never started within ${PIDFILE_WAIT_MS} ms (verify exit: ${JSON.stringify(exit)})\nstderr: ${stderr}`);
    pid = Number(readFileSync(pidFile, "utf8"));
    const gone = await waitFor(() => !processAlive(pid), KILL_SEEN_MS);
    assert.ok(gone, `the background process ${pid} was still alive ${KILL_SEEN_MS} ms after its parent exited, so the group was not killed; verify still running: ${exit === undefined}\nstderr: ${stderr}`);
    assert.ok(await waitFor(() => exit !== undefined, VERIFY_EXIT_MS), `the background process is gone but verify did not finish within ${VERIFY_EXIT_MS} ms\nstderr: ${stderr}`);
    assert.deepEqual(exit, { status: 0, signal: null }, `verify did not finish cleanly\nstderr: ${stderr}`);
  } finally {
    if (exit === undefined) verify.kill("SIGKILL");
    if (pid > 0 && processAlive(pid)) process.kill(pid, "SIGKILL");
  }
}));

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("each log is capped near 64 KiB and all logs share a 1 MiB budget", withProject((p) => {
  const noisy = node(`process.stdout.write("x".repeat(200 * 1024), () => process.exit(0))`);
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V2 = { commands: Array.from({ length: 40 }, () => noisy) };
  configure(p, checks);
  assert.equal(runVerify(p).code, 0);
  const sizes = readdirSync(p.evidence).filter((f) => /^V2-\d+\.log$/.test(f)).map((f) => readFileSync(join(p.evidence, f)).length);
  assert.equal(sizes.length, 40);
  const first = readFileSync(join(p.evidence, "V2-1.log")).length;
  assert.ok(first > 60 * 1024 && first < 66 * 1024, `first log is ${first} bytes`);
  const total = sizes.reduce((a, b) => a + b, 0);
  assert.ok(total < 1.25 * MIB, `logs total ${total} bytes`);
  assert.ok(Math.min(...sizes) >= 3 * 1024, "a log is cut below its minimum");
  assert.ok(existsSync(join(p.evidence, "verify.json")));
}));

// 4. Template.
test("the template's id and repository are placeholders; the runbook states the rule count and the include rule", () => {
  const found = findPlaceholders(TEMPLATES).filter((f) => f.path === ".kiln/project.yaml").map((f) => f.line);
  assert.deepEqual(found.slice(0, 2), [2, 3]);
  const doc = readFileSync(join(TEMPLATES, "docs", "runbooks", "verify.md"), "utf8");
  assert.match(doc, new RegExp(`${RULES.length} rules instead of 150`));
  assert.match(doc, /Do not `include` a file from outside the guardrail paths/);
  assert.match(doc, /The engine is Kiln/);
});
