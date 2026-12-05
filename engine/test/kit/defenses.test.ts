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

function adversarialInputs(): [string, string][] {
  const inputs: [string, string][] = [];
  for (const [rule, secret] of Object.entries(fakeSecrets())) {
    inputs.push([`${rule}: repeated`, repeatTo(`${secret}\n`)]);
    inputs.push([`${rule}: near miss`, repeatTo(`${secret.slice(0, -1)}!\n`)]);
    for (const filler of ["A", "-", "_", "a", "0", ".", "/"]) inputs.push([`${rule}: prefix + ${filler}`, secret.slice(0, 12) + repeatTo(filler)]);
    inputs.push([`${rule}: halves`, repeatTo(`${secret.slice(0, secret.length >> 1)}${secret.slice(0, secret.length >> 1)}`)]);
  }
  const head = "-----BEGIN RSA PRIVATE KEY-----";
  for (const unit of ["a: ", "Proc-Type: ", "a:\t", "\\n", "# ", "// ", " ", "\n", "A: b\n"]) {
    inputs.push([`pem: header + ${JSON.stringify(unit)} + !`, `${head}${repeatTo(unit)}!`]);
    inputs.push([`pem: header + ${JSON.stringify(unit)} x40 + !`, `${head}${unit.repeat(40)}!`]);
  }
  inputs.push(["pem: headers", repeatTo(`${head} `)], ["pem: BEGIN", repeatTo("-----BEGIN ")], ["pem: BEGIN words", `-----BEGIN ${repeatTo("A ")}`]);
  inputs.push(["url: scheme", repeatTo("a://x:")], ["url: long parts", repeatTo(`a://${"x".repeat(64)}:${"y".repeat(128)} `)]);
  inputs.push(["jwt: parts", repeatTo(`eyJ${"a".repeat(10)}.`)], ["jwt: long", `eyJ${repeatTo("a")}`]);
  return inputs;
}

test("no rule can be made to backtrack: every adversarial input of up to 1 MiB is scanned within a limit", { timeout: 300000 }, () => {
  const slow: string[] = [];
  for (const [name, text] of adversarialInputs()) {
    const started = Date.now();
    scanText(text, { path: "adversarial.txt" });
    const ms = Date.now() - started;
    if (ms > 3000) slow.push(`${name}: ${ms} ms`);
  }
  assert.deepEqual(slow, []);
});

test("the scanner's private key rule is linear on the input that hung the regex", () => {
  const started = Date.now();
  scanText(`-----BEGIN PRIVATE KEY-----${"a: ".repeat(40)}!`);
  assert.ok(Date.now() - started < 1000);
  scanText(`${"-----BEGIN PRIVATE KEY-----"}${"a: ".repeat(300000)}!`);
  assert.ok(Date.now() - started < 5000);
});

test("redactPath is linear on adversarial paths too", () => {
  const started = Date.now();
  redactPath(`-----BEGIN PRIVATE KEY-----${"a: ".repeat(300000)}!`);
  redactPath(repeatTo("ghp_"));
  assert.ok(Date.now() - started < 5000);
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
