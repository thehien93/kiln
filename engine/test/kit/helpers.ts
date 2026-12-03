import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadVerifyResult } from "../../src/contract/index.ts";
import type { VerifyResult } from "../../src/contract/index.ts";

export const TEMPLATES = new URL("../../../kit/templates/", import.meta.url).pathname;

/** Fake secrets for every rule, built at run time so no scanner or push protection sees a literal. */
export function fakeSecrets(): Record<string, string> {
  const a = (n: number): string => "A".repeat(n);
  return {
    "private-key": `-----BEGIN ${"RSA "}PRIVATE KEY-----\n${"MIIE".repeat(8)}\n`,
    "aws-access-key-id": `${"AK"}IA${a(16)}`,
    "github-token": `${"gh"}p_${a(36)}`,
    "github-fine-grained-token": `${"github"}_pat_${a(60)}`,
    "slack-token": `${"xox"}b-${a(24)}`,
    "anthropic-api-key": `${"sk"}-ant-${a(30)}`,
    "openai-api-key": `${"sk"}-${a(48)}`,
    "google-api-key": `${"AI"}za${a(35)}`,
    "stripe-live-key": `${"sk"}_live_${a(28)}`,
    "npm-token": `${"npm"}_${a(36)}`,
    "gitlab-token": `${"glpat"}-${a(24)}`,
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

export function startVerify(p: Project, extra: Record<string, string> = {}) {
  return spawn(join(p.root, "scripts", "verify"), [], { cwd: p.root, env: cleanEnv(p, extra), stdio: "ignore" });
}
