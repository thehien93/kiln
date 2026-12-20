import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadVerifyResult } from "../../src/contract/index.ts";
import type { VerifyResult } from "../../src/contract/index.ts";

export const TEMPLATES = new URL("../../../kit/templates/", import.meta.url).pathname;

/** Fake secrets for every rule, built at run time so no scanner or push protection sees a literal. */
export function fakeSecrets(): Record<string, string> {
  // Varied characters: a body of one repeated character is a placeholder, not a finding.
  const mixed = "Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zC";
  const v = (n: number): string => mixed.repeat(Math.ceil(n / mixed.length)).slice(0, n);
  const u = (n: number): string => v(n + 40).toUpperCase().slice(0, n);
  return {
    "private-key": `-----BEGIN ${"RSA "}PRIVATE KEY-----\n${"MIIE".repeat(8)}\n`,
    "aws-access-key-id": `${"AK"}IA${u(16)}`,
    "github-token": `${"gh"}p_${v(36)}`,
    "github-app-token": `${"gh"}s_1234567_${"ey"}J${v(40)}.${"ey"}J${v(90)}.${v(340)}`,
    "github-fine-grained-token": `${"github"}_pat_${v(60)}`,
    "slack-token": `${"xox"}b-${v(24)}`,
    "anthropic-api-key": `${"sk"}-ant-${v(30)}`,
    "openai-api-key": `${"sk"}-${v(48)}`,
    "google-api-key": `${"AI"}za${v(35)}`,
    "stripe-key": `${"sk"}_test_${v(28)}`,
    "stripe-webhook-secret": `${"whsec"}_${v(30)}`,
    "slack-app-token": `${"xapp"}-1-${v(40)}`,
    "slack-webhook-url": `https://hooks.${"slack"}.com/services/T${v(10)}/B${v(10)}/${v(24)}`,
    "sendgrid-api-key": `${"SG"}.${v(22)}.${v(43)}`,
    jwt: `${"eyJ"}${v(12)}.${"eyJ"}${v(12)}.${v(12)}`,
    "url-password": `postgres://app:${"Zq9xK2mP7w"}@db.internal:5432`,
    "npm-token": `${"npm"}_${v(36)}`,
    "gitlab-token": `${"glpat"}-${v(24)}`,
  };
}

export type Checks = Record<string, unknown>;
const OK = ["node", "-e", "process.exit(0)"];

/** A checks.json where every tier runs one passing command. */
export function passingChecks(): Checks {
  const tier = { commands: [OK] };
  return { version: 1, tiers: { V1: tier, V2: tier, V3: tier, V4: tier }, dependency_paths: ["node_modules"] };
}

export type Project = { root: string; evidence: string; cleanup: () => void };

/** Copy the templates into a temp project whose path contains a space, without .git. */
export function installKit(): Project {
  const base = mkdtempSync(join(tmpdir(), "kiln kit "));
  const root = join(base, "my project");
  cpSync(TEMPLATES, root, { recursive: true });
  const evidence = join(base, "evidence dir");
  return {
    root,
    evidence,
    cleanup: () => {
      chmodTree(base, true);
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** Make the project configured: every tier passes, setup-generate is a no-op. */
export function configure(p: Project, checks: Checks = passingChecks()): void {
  for (const f of [".kiln/project.yaml", "AGENTS.md", "ARCHITECTURE.md", "docs/runbooks/testing.md"]) {
    const file = join(p.root, f);
    writeFileSync(file, readFileSync(file, "utf8").replace(/REPLACE-[A-Za-z0-9-]*|replace-me/g, "filled-in"));
  }
  writeFileSync(join(p.root, ".kiln", "checks.json"), JSON.stringify(checks));
  const makefile = join(p.root, "Makefile");
  writeFileSync(makefile, `${readFileSync(makefile, "utf8")}\nGENERATE_CMD = true\n`);
}

export function write(p: Project, rel: string, text: string): void {
  mkdirSync(dirname(join(p.root, rel)), { recursive: true });
  writeFileSync(join(p.root, rel), text);
}

export function chmodTree(dir: string, writable: boolean): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (writable) chmodSync(full, 0o755);
      chmodTree(full, writable);
      if (!writable) chmodSync(full, 0o555);
    } else chmodSync(full, writable ? 0o644 : statSync(full).mode & ~0o222);
  }
}

/** Every file with its size and mtime, to prove that a run wrote nothing into the project. */
export function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      const s = statSync(full);
      out.push(`${full} ${s.isDirectory() ? "d" : s.size} ${s.mtimeMs}`);
      if (e.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out.sort();
}

export function cleanEnv(p: Project, extra: Record<string, string> = {}): Record<string, string> {
  // The first PATH entry is the Node running the tests, so a volta shim cannot pick another Node.
  return { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: p.evidence, KILN_EVIDENCE_DIR: p.evidence, ...extra };
}

export type VerifyRun = { code: number | null; stdout: string; stderr: string; result: VerifyResult; raw: string };

export function readResult(p: Project): { result: VerifyResult; raw: string } {
  const raw = readFileSync(join(p.evidence, "verify.json"), "utf8");
  return { result: loadVerifyResult(raw), raw };
}

/** Run scripts/verify and check the invariant that the exit code agrees with verify.json. */
export function runVerify(p: Project, extra: Record<string, string> = {}): VerifyRun {
  const r = spawnSync(join(p.root, "scripts", "verify"), [], { cwd: p.root, env: cleanEnv(p, extra), encoding: "utf8" });
  const { result, raw } = readResult(p);
  const agree = (r.status === 0) === result.passed;
  if (!agree) throw new Error(`exit ${r.status} disagrees with passed=${result.passed}\n${r.stdout}\n${r.stderr}`);
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, result, raw };
}

/** Run scripts/verify without reading verify.json (for runs where it must not exist or cannot be trusted). */
export function spawnVerify(p: Project, extra: Record<string, string> = {}, path?: string): { status: number | null; stdout: string; stderr: string } {
  const env = { ...cleanEnv(p, extra), ...(path === undefined ? {} : { PATH: path }) };
  const r = spawnSync(join(p.root, "scripts", "verify"), [], { cwd: p.root, env, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

export function startVerify(p: Project, extra: Record<string, string> = {}) {
  return spawn(join(p.root, "scripts", "verify"), [], { cwd: p.root, env: cleanEnv(p, extra), stdio: "ignore" });
}
