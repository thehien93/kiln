import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findPlaceholders } from "../../../kit/templates/.kiln/lib/project-checks.mjs";
import { RULES, redactPath, scanText } from "../../../kit/templates/.kiln/lib/secret-scan.mjs";
import { writeVerified } from "../../../kit/templates/.kiln/lib/write-result.mjs";
import type { Project } from "./helpers.ts";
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

// Catastrophic backtracking: the engine scans hostile diffs in-process.
const MIB = 1024 * 1024;
const repeatTo = (unit: string, bytes = MIB): string => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);

/** Every input is built to `bytes`; the counted variants (x40) grow with it, so each input has a small and a large form. */
function adversarialInputs(bytes: number): [string, string][] {
  const inputs: [string, string][] = [];
  const count = Math.max(1, Math.round((40 * bytes) / MIB));
  for (const [rule, secret] of Object.entries(fakeSecrets())) {
    inputs.push([`${rule}: repeated`, repeatTo(`${secret}\n`, bytes)]);
    inputs.push([`${rule}: near miss`, repeatTo(`${secret.slice(0, -1)}!\n`, bytes)]);
    for (const filler of ["A", "-", "_", "a", "0", ".", "/"]) inputs.push([`${rule}: prefix + ${filler}`, secret.slice(0, 12) + repeatTo(filler, bytes)]);
    inputs.push([`${rule}: halves`, repeatTo(`${secret.slice(0, secret.length >> 1)}${secret.slice(0, secret.length >> 1)}`, bytes)]);
  }
  const head = "-----BEGIN RSA PRIVATE KEY-----";
  for (const unit of ["a: ", "Proc-Type: ", "a:\t", "\\n", "# ", "// ", " ", "\n", "A: b\n"]) {
    inputs.push([`pem: header + ${JSON.stringify(unit)} + !`, `${head}${repeatTo(unit, bytes)}!`]);
    inputs.push([`pem: header + ${JSON.stringify(unit)} counted + !`, `${head}${unit.repeat(count)}!`]);
  }
  inputs.push(["pem: headers", repeatTo(`${head} `, bytes)], ["pem: BEGIN", repeatTo("-----BEGIN ", bytes)], ["pem: BEGIN words", `-----BEGIN ${repeatTo("A ", bytes)}`]);
  inputs.push(["url: scheme", repeatTo("a://x:", bytes)], ["url: long parts", repeatTo(`a://${"x".repeat(64)}:${"y".repeat(128)} `, bytes)]);
  inputs.push(["jwt: parts", repeatTo(`eyJ${"a".repeat(10)}.`, bytes)], ["jwt: long", `eyJ${repeatTo("a", bytes)}`]);
  return inputs;
}

/**
 * CPU time of `fn` (user + system of this process), in ms. The scan is synchronous, so while it runs the process
 * does nothing else; a loaded machine stretches the wall clock but not the CPU time the scan itself needs.
 */
function cpuMs(fn: () => void): number {
  const t0 = process.cpuUsage();
  fn();
  const d = process.cpuUsage(t0);
  return (d.user + d.system) / 1000;
}

const SMALL = 64 * 1024;
const GROWTH = MIB / SMALL; // 16: linear work grows 16x between the two sizes, quadratic work 256x
// Linear work grows 16x; n^1.5 work grows 64x and quadratic work 256x. The bound is 2x the linear growth (32x), so
// even n^1.5 is caught, whatever the machine's speed. It is a security bound: do not raise it to quiet a flake.
const MAX_GROWTH = GROWTH * 2;
// A fixed cost that does not grow with the input (regex setup, JIT) must not make a small input look "too fast".
const NOISE_FLOOR_MS = 1;
// Both sizes get the same number of samples, taken in turns (small, large, small, ...). Why: unloaded, these rules
// grow 18 to 21x (GC time in the large run is 0). On CI the failures (issue #98) were 32.0, 32.1, 32.5, 32.7 and 33.3x,
// all just over the bound: a 200 ms large sample is hit by contention on a shared host far more often than a 6 ms
// small one, and the old code took the minimum of 5 small but only 3 large samples. The minimum of equally many
// samples taken side by side sees the same quiet windows. The cause is not proven beyond that; this makes the measure
// symmetric and does not touch the bound. There is no retry of the test: more samples only lower a minimum, and
// a rule with n^1.5 or n^2 work stays far above the bound at every sample (see the synthetic-rule test below).
// A small sample is a batch of scans that adds up to at least MIN_SAMPLE_MS of CPU, divided by their number: a single
// 64 KiB scan takes 1 to 6 ms, so its CPU time is decided by timer resolution and noise (CI failed with 1.2 ms for the
// small size and a ratio of 33).
const MIN_SAMPLE_MS = 20;
const MIN_PAIRS = 5;
const MAX_PAIRS = 15;

// A batch ends by CPU time, but a CPU clock that does not move (cpuMs returns 0) would never end it. So it also ends at
// a number of repetitions and at a wall time, and reaching either is a failure of the test, never "fast enough".
const MAX_BATCH_REPS = 5000;
const MAX_BATCH_WALL_MS = 10_000;

/** CPU time of one scan, from a batch of at least MIN_SAMPLE_MS. The clocks are parameters so a test can stop them. */
function batchedCpuMs(fn: () => void, cpu: (fn: () => void) => number = cpuMs, now: () => number = Date.now): number {
  const started = now();
  let total = 0;
  let reps = 0;
  do {
    total += cpu(fn);
    reps++;
    if (total < MIN_SAMPLE_MS && (reps >= MAX_BATCH_REPS || now() - started > MAX_BATCH_WALL_MS)) {
      throw new Error(`the CPU clock does not measure this scan: ${reps} repetitions in ${now() - started} ms of wall time added up to ${total} ms of CPU (need ${MIN_SAMPLE_MS} ms); the growth cannot be measured`);
    }
  } while (total < MIN_SAMPLE_MS);
  return total / reps;
}

test("a CPU clock that stands still fails the batch within a second or two, with a message; it is never 'fast enough'", () => {
  const t0 = Date.now();
  assert.throws(() => batchedCpuMs(() => {}, () => 0), /the CPU clock does not measure this scan: 5000 repetitions/);
  let wall = 0;
  assert.throws(() => batchedCpuMs(() => {}, () => 0, () => (wall += 4000)), /the CPU clock does not measure this scan: 3 repetitions/);
  assert.ok(Date.now() - t0 < 2000, "the test itself must not wait");
  assert.equal(batchedCpuMs(() => {}, () => MIN_SAMPLE_MS), MIN_SAMPLE_MS, "a clock that moves ends the batch at once");
});

function growthOf(scan: (text: string) => void, small: string, large: string): { cpuSmall: number; cpuLarge: number; pairs: number } {
  scan(small); // not measured: compiles the rule's code
  let cpuSmall = Infinity;
  let cpuLarge = Infinity;
  let pairs = 0;
  while (pairs < MAX_PAIRS) {
    pairs++;
    cpuSmall = Math.min(cpuSmall, batchedCpuMs(() => scan(small)));
    cpuLarge = Math.min(cpuLarge, cpuMs(() => scan(large)));
    // Stops early only on a pass that holds with the minima so far; a fail always has used all the samples.
    if (pairs >= MIN_PAIRS && cpuLarge <= Math.max(cpuSmall, NOISE_FLOOR_MS) * MAX_GROWTH) break;
  }
  return { cpuSmall: Math.max(cpuSmall, NOISE_FLOOR_MS), cpuLarge, pairs };
}

// Fail fast on a rule that is far beyond the bound. A synchronous scan cannot be interrupted, and a quadratic rule at
// 1 MiB runs for many minutes (a mutant of one real rule did not finish within 650 s: the test's own timeout cannot
// stop it). So an input is first run at 256 KiB, 4x the small size: linear work grows 4x, n^1.5 8x, n^2 16x. Only a
// growth of 12x or more (3x linear) ends the input there, as a failure; anything less goes on to the 1 MiB check
// above, which keeps the bound of 32x. This can only turn a pass into a failure at 12x, never a failure into a pass.
const MID = 256 * 1024;
const MID_GROWTH = MID / SMALL;
const MID_ABORT_GROWTH = MID_GROWTH * 3;

function growthRatios(scan: (text: string) => void, inputs: (bytes: number) => [string, string][]): string[] {
  const small = new Map(inputs(SMALL));
  const mid = new Map(inputs(MID));
  const bad: string[] = [];
  for (const [name, large] of inputs(MIB)) {
    const smallText = small.get(name)!;
    scan(smallText); // not measured: compiles the rule's code
    const cpuSmall0 = Math.max(batchedCpuMs(() => scan(smallText)), NOISE_FLOOR_MS);
    const cpuMid = Math.min(...Array.from({ length: 3 }, () => cpuMs(() => scan(mid.get(name)!))));
    if (cpuMid > cpuSmall0 * MID_ABORT_GROWTH) {
      bad.push(`${name}: ${cpuSmall0.toFixed(1)} ms at ${SMALL} bytes, ${cpuMid.toFixed(1)} ms at ${MID} bytes (${(cpuMid / cpuSmall0).toFixed(1)}x for 4x the size, over ${MID_ABORT_GROWTH}x: stopped before the 1 MiB run)`);
      continue;
    }
    const { cpuSmall, cpuLarge, pairs } = growthOf(scan, smallText, large);
    if (cpuLarge > cpuSmall * MAX_GROWTH) bad.push(`${name}: ${cpuSmall.toFixed(1)} ms at ${SMALL} bytes, ${cpuLarge.toFixed(1)} ms at ${MIB} bytes (${(cpuLarge / cpuSmall).toFixed(1)}x, best of ${pairs} each)`);
  }
  return bad;
}

test("no rule can be made to backtrack: the CPU time of every adversarial input grows no faster than linearly from 64 KiB to 1 MiB", { timeout: 600000 }, () => {
  assert.deepEqual(growthRatios((text) => scanText(text, { path: "adversarial.txt" }), adversarialInputs), []);
});

// The measure itself: a scan whose work grows as n^power is red, one that grows linearly is not. `steps` is chosen
// so that 1 MiB costs about 5e7 additions whatever the power; a power that is mutated into the scan makes it red.
let sink = 0;
function syntheticScan(power: number, addsAtMiB = 5e7): (text: string) => void {
  const perUnit = addsAtMiB / Math.pow(MIB, power);
  return (text) => {
    const steps = Math.pow(text.length, power) * perUnit;
    let x = 0;
    for (let i = 0; i < steps; i++) x += i;
    sink += x;
  };
}
const syntheticInput = (bytes: number): [string, string][] => [["synthetic", "x".repeat(bytes)]];

test("the growth measure: linear work passes, n^1.5 work and n^2 work are red", () => {
  assert.deepEqual(growthRatios(syntheticScan(1), syntheticInput), []);
  for (const power of [1.5, 2]) {
    const bad = growthRatios(syntheticScan(power), syntheticInput);
    assert.equal(bad.length, 1, `a rule with n^${power} work must be red`);
    assert.match(bad[0]!, /best of 15 each/, "a fail that reaches the 1 MiB run uses every sample");
  }
  // Heavy enough that the 256 KiB step already shows 16x over the 64 KiB step: it stops there, without the 1 MiB run.
  const heavy = growthRatios(syntheticScan(2, 1e9), syntheticInput);
  assert.equal(heavy.length, 1);
  assert.match(heavy[0]!, /stopped before the 1 MiB run/);
  assert.ok(Number.isFinite(sink));
});

test("the scanner's private key rule is linear on the input that hung the regex", () => {
  const pem = (n: number): [string, string][] => [["pem", `-----BEGIN PRIVATE KEY-----${"a: ".repeat(n)}!`]];
  const inputs = (bytes: number): [string, string][] => pem(Math.round(bytes / 3));
  assert.deepEqual(growthRatios((text) => scanText(text), inputs), []);
});

test("redactPath is linear on adversarial paths too", () => {
  const inputs = (bytes: number): [string, string][] => [
    ["pem path", `-----BEGIN PRIVATE KEY-----${"a: ".repeat(Math.round(bytes / 3))}!`],
    ["token prefix", repeatTo("ghp_", bytes)],
  ];
  assert.deepEqual(growthRatios((text) => redactPath(text), inputs), []);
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

test("a background process that holds stdout does not hang the tier and is killed", withProject((p) => {
  const pidFile = join(p.root, ".cache", "bg.pid");
  mkdirSync(join(p.root, ".cache"));
  const spawnBg = `const { spawn } = require("child_process"); const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"] }); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref(); process.exit(0)`;
  withV2(p, [node(spawnBg)]);
  const started = Date.now();
  const r = spawnSync(join(p.root, "scripts", "verify"), [], { cwd: p.root, env: cleanEnv(p), encoding: "utf8", timeout: 40000 });
  assert.equal(r.status, 0, `verify did not finish (status ${r.status}, signal ${r.signal})`);
  assert.ok(Date.now() - started < 20000, "the tier waited for the background process");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), "the background process is still running");
}));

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
