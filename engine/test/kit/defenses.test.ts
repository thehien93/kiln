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

const best = (fn: () => void, runs = 3): number => Math.min(...Array.from({ length: runs }, () => cpuMs(fn)));

const SMALL = 64 * 1024;
const GROWTH = MIB / SMALL; // 16: linear work grows 16x between the two sizes, quadratic work 256x
// Linear work grows 16x; n^1.5 work grows 64x and quadratic work 256x. The bound is 2x the linear growth (32x), so
// even n^1.5 is caught, whatever the machine's speed. It is a security bound: do not raise it to quiet a flake.
const MAX_GROWTH = GROWTH * 2;
// A fixed cost that does not grow with the input (regex setup, JIT) must not make a small input look "too fast".
const NOISE_FLOOR_MS = 1;

function growthRatios(scan: (text: string) => void, inputs: (bytes: number) => [string, string][]): string[] {
  const small = new Map(inputs(SMALL));
  const bad: string[] = [];
  for (const [name, large] of inputs(MIB)) {
    const small1 = small.get(name)!;
    const cpuSmall = Math.max(best(() => scan(small1), 5), NOISE_FLOOR_MS);
    const cpuLarge = best(() => scan(large), 3);
    if (cpuLarge > cpuSmall * MAX_GROWTH) bad.push(`${name}: ${cpuSmall.toFixed(1)} ms at ${SMALL} bytes, ${cpuLarge.toFixed(1)} ms at ${MIB} bytes`);
  }
  return bad;
}

test("no rule can be made to backtrack: the CPU time of every adversarial input grows no faster than linearly from 64 KiB to 1 MiB", { timeout: 600000 }, () => {
  assert.deepEqual(growthRatios((text) => scanText(text, { path: "adversarial.txt" }), adversarialInputs), []);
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
