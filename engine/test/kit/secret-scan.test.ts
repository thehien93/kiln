import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fingerprint, parseAllow, redactPath, scanText, scanTree, RULES } from "../../../kit/templates/.kiln/lib/secret-scan.mjs";
import { fakeSecrets } from "./helpers.ts";

const secrets = fakeSecrets();

test("every rule finds its secret, and the finding never contains it", () => {
  for (const [rule, secret] of Object.entries(secrets)) {
    const findings = scanText(`first line\nkey = "${secret}"\n`, { path: "a.txt" });
    assert.equal(findings.length, 1, rule);
    const [f] = findings;
    assert.equal(f?.rule, rule);
    assert.equal(f?.line, 2);
    assert.equal(f?.path, "a.txt");
    assert.equal(f?.fingerprint, fingerprint(secret.trim()));
    assert.ok(!JSON.stringify(f).includes(secret.slice(8)), `${rule} finding leaks the secret`);
  }
  assert.deepEqual(Object.keys(secrets).sort(), [...RULES].sort(), "a rule has no test");
});

test("clean text and near misses give no finding", () => {
  const text = [
    "const NPM_TOKEN = process.env.NPM_TOKEN;",
    "ghp_tooshort",
    "-----BEGIN PRIVATE KEY-----", // header without a body is a description, not a key
    "AKIAshort",
    "sk-ant-x",
    "# 'gh' + 'p_' split literals are a known limit",
  ].join("\n");
  assert.deepEqual(scanText(text), []);
});

test("an allow entry pins one fingerprint at one path and nothing else", () => {
  const secret = secrets["github-token"] as string;
  const other = `ghp_${"Zy8xW7vU6tS5rQ4pN3mK2jH1gF0dCbAe9x7z".slice(0, 36)}`;
  const allow = parseAllow(
    JSON.stringify({
      allow: [{ rule: "github-token", path: "tests/fixtures/**", fingerprint: fingerprint(secret), reason: "fake token in a fixture" }],
    }),
  );
  assert.deepEqual(scanText(secret, { path: "tests/fixtures/a/b.txt", allow }), []);
  assert.equal(scanText(secret, { path: "src/a.txt", allow }).length, 1, "another path");
  assert.equal(scanText(other, { path: "tests/fixtures/a.txt", allow }).length, 1, "another secret");
});

test("a malformed allow file throws instead of allowing everything", () => {
  const entry = { rule: "github-token", path: "a", fingerprint: "0123456789abcdef", reason: "x" };
  assert.throws(() => parseAllow("{"), /not valid JSON/);
  assert.throws(() => parseAllow("[]"), /must be an object/);
  assert.throws(() => parseAllow(JSON.stringify({ allows: [] })), /exactly/);
  assert.throws(() => parseAllow(JSON.stringify({ allow: [{ ...entry, rule: "nope" }] })), /rule/);
  assert.throws(() => parseAllow(JSON.stringify({ allow: [{ ...entry, fingerprint: "*" }] })), /fingerprint/);
  assert.throws(() => parseAllow(JSON.stringify({ allow: [{ ...entry, reason: " " }] })), /reason/);
  assert.throws(() => parseAllow(JSON.stringify({ allow: [{ ...entry, extra: 1 }] })), /unknown key/);
  assert.equal(parseAllow(JSON.stringify({ allow: [entry] })).length, 1);
});

test("scanTree walks without git, skips the root .git, skip paths and symlinks, reads binary files as latin1", () => {
  const root = mkdtempSync(join(tmpdir(), "kiln scan "));
  try {
    const secret = secrets["aws-access-key-id"] as string;
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "src", "a.ts"), `const k = "${secret}";\n`);
    writeFileSync(join(root, ".git", "config"), secret);
    writeFileSync(join(root, "node_modules", "dep.js"), secret);
    writeFileSync(join(root, "bin.dat"), Buffer.concat([Buffer.from([0]), Buffer.from(secret)]));
    symlinkSync(join(root, "src", "a.ts"), join(root, "link.ts"));
    const result = scanTree(root, { skip: ["node_modules/"] });
    assert.deepEqual(
      result.findings.map((f) => `${f.path}:${f.line}`).sort(),
      ["bin.dat:1", "src/a.ts:1"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GitHub tokens of both formats are found once, under the rule and fingerprint they had before (#110)", () => {
  const body = "Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zCAb3dE5gH";
  for (const kind of ["p", "o", "u", "s", "r"]) {
    const old = `${"gh"}${kind}_${body}`;
    for (const text of [old, `x=${old}-tail`, `${old}.next`, `a_${old}_b`]) {
      const found = scanText(text, { path: "a.txt" });
      assert.deepEqual(found.map((f) => [f.rule, f.fingerprint]), [["github-token", fingerprint(old)]], text.slice(0, 12));
    }
  }
  const token = secrets["github-app-token"] as string;
  for (const text of [token, `TOKEN=${token}`, `{"token":"${token}"}`, `https://x-access-token:${token}@github.com/a/b`, `export_${token}`, `a\n${token}\nb`]) {
    assert.ok(scanText(text, { path: "a.txt" }).some((f) => f.rule === "github-app-token"), text.slice(0, 20));
  }
  assert.equal(scanText(token.slice(0, 80)).length, 1, "a token that was cut is still a finding");
  assert.equal(redactPath(`a/${token}/b`), "a/[redacted:github-app-token]/b");
  assert.deepEqual(scanText(`${"gh"}s_APPID_JWT ${"gh"}s_${"x".repeat(60)} ${"gh"}s_${"x_".repeat(30)} my_ghs_count`), [], "the format name and placeholders are no finding");
});

test("the bounds of the GitHub rules: 36 characters, and every token of either shape has a rule (#110)", () => {
  const body = "Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zCqW7eR5tY2uI9";
  const rules = (text: string): string[] => scanText(text, { path: "a.txt" }).map((f) => f.rule);
  const s = `${"gh"}s_`;
  for (const n of [1, 7, 34, 35]) assert.deepEqual(rules(`${s}${body.slice(0, n)}_${body}`), ["github-app-token"], `${n} characters before the first _`);
  for (const n of [36, 37]) assert.deepEqual(rules(`${s}${body.slice(0, n)}_${body}`), ["github-token"], `${n} characters before the first _`);
  const mixed = `1234567_${body}`;
  assert.deepEqual(rules(`${s}${mixed.slice(0, 35)} `), []);
  assert.deepEqual(rules(`${s}${mixed.slice(0, 36)} `), ["github-app-token"]);
  for (const sign of [".", "_", "-"]) assert.deepEqual(rules(`${s}1234567${sign}${body.slice(0, 28)} `), ["github-app-token"], `a token with ${sign}`);
  assert.deepEqual(rules(`${s}${body.slice(0, 35)} `), []);
  assert.deepEqual(rules(`${s}${body.slice(0, 36)} `), ["github-token"]);
});
