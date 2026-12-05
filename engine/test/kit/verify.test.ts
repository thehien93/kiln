import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Checks, Project } from "./helpers.ts";
import {
  chmodTree, cleanEnv, configure, fakeSecrets, installKit, passingChecks, readResult, runVerify, snapshot, startVerify, write,
} from "./helpers.ts";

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

const statuses = (r: ReturnType<typeof runVerify>): string => r.result.tiers.map((t) => `${t.tier}:${t.status}`).join(" ");
const node = (code: string): string[] => ["node", "-e", code];

test("a configured project passes V1 to V4 in order and writes a valid verify.json", withProject((p) => {
  const trace = join(p.root, ".cache", "trace.txt");
  mkdirSync(join(p.root, ".cache"));
  const step = (name: string): string[] => node(`require("fs").appendFileSync(${JSON.stringify(trace)}, "${name}\\n")`);
  const tier = (n: string) => ({ commands: [step(`${n}a`), step(`${n}b`)] });
  configure(p, { ...passingChecks(), tiers: { V1: tier("1"), V2: tier("2"), V3: tier("3"), V4: tier("4") } });
  const r = runVerify(p);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(statuses(r), "V1:pass V2:pass V3:pass V4:pass");
  assert.deepEqual(readFileSync(trace, "utf8").trim().split("\n"), ["1a", "1b", "2a", "2b", "3a", "3b", "4a", "4b"]);
}));

test("it stops at the first failing tier and marks the rest skipped", withProject((p) => {
  const marker = join(p.root, ".cache", "ran-v3");
  mkdirSync(join(p.root, ".cache"));
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V2 = { commands: [node("process.exit(3)")] };
  checks.tiers.V3 = { commands: [node(`require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`)] };
  configure(p, checks);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.equal(statuses(r), "V1:pass V2:fail V3:skipped V4:skipped");
  assert.match(r.result.tiers[1]?.summary ?? "", /exit 3/);
  assert.equal(existsSync(marker), false, "V3 ran after V2 failed");
}));

test("a required tier without commands fails, it does not pass", withProject((p) => {
  configure(p, { ...passingChecks(), tiers: { V1: { commands: [] }, V2: { commands: [] }, V3: { commands: [] }, V4: { commands: [] } } });
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.equal(statuses(r), "V1:fail V2:skipped V3:skipped V4:skipped");
  assert.match(r.result.tiers[0]?.summary ?? "", /no commands.*checks\.json/);
}));

test("the template as shipped fails: nothing is configured", withProject((p) => {
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.match(r.result.tiers[0]?.summary ?? "", /setup-generate failed/);
  assert.match(readFileSync(join(p.evidence, "setup-generate.log"), "utf8"), /not configured/);
}));

test("an explicitly off tier is skipped, and a project with nothing passing still fails", withProject((p) => {
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V4 = { off: "no browser tests yet" };
  configure(p, checks);
  const r = runVerify(p);
  assert.equal(r.code, 0);
  assert.equal(statuses(r), "V1:pass V2:pass V3:pass V4:skipped");
  const allOff = { version: 1, tiers: Object.fromEntries(["V1", "V2", "V3", "V4"].map((t) => [t, { off: "x" }])) };
  write(p, ".kiln/checks.json", JSON.stringify(allOff));
  const r2 = runVerify(p);
  assert.equal(r2.code, 1, "no tier passed");
  assert.equal(r2.result.tiers[0]?.tier, "V1");
}));

test("setup-generate failure is a V1 failure and no tier runs", withProject((p) => {
  configure(p);
  write(p, "Makefile", `${readFileSync(join(p.root, "Makefile"), "utf8")}\nGENERATE_CMD = exit 7\n`);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.equal(statuses(r), "V1:fail V2:skipped V3:skipped V4:skipped");
  assert.match(r.result.tiers[0]?.summary ?? "", /^setup-generate failed \(exit 2\)/ /* make reports 2 for a failed recipe */);
}));

test("it runs without .git, with a fake git that fails, in a read-only checkout, and writes only to the evidence dir", withProject((p) => {
  configure(p);
  mkdirSync(join(p.root, ".cache"));
  const bin = join(p.root, "..", "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\necho git was called >&2\nexit 1\n", { mode: 0o755 });
  assert.equal(existsSync(join(p.root, ".git")), false);
  chmodTree(p.root, false);
  const before = snapshot(p.root);
  try {
    const r = runVerify(p, { PATH: `${bin}:${cleanEnv(p).PATH}` });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stderr.includes("git was called"), false);
  } finally {
    chmodTree(p.root, true);
  }
  assert.deepEqual(snapshot(p.root), before, "verify wrote into the project");
  assert.ok(readdirSync(p.evidence).includes("verify.json"));
}));

test("a crashing command (exit 139, not found) is a failed tier with a valid file", withProject((p) => {
  for (const [argv, re] of [[node("process.exit(139)"), /exit 139/], [["definitely-not-a-command-xyz"], /could not start: ENOENT/]] as const) {
    const checks = passingChecks() as { tiers: Record<string, unknown> };
    checks.tiers.V3 = { commands: [argv] };
    configure(p, checks);
    const r = runVerify(p);
    assert.equal(r.code, 1);
    assert.equal(statuses(r), "V1:pass V2:pass V3:fail V4:skipped");
    assert.match(r.result.tiers[2]?.summary ?? "", re);
  }
}));

test("a broken checks.json is a failure with a valid verify.json", withProject((p) => {
  configure(p);
  for (const text of ["{", JSON.stringify({ version: 1, tiers: { V1: { comands: [] } } }), JSON.stringify({ ...passingChecks(), extra: 1 })]) {
    write(p, ".kiln/checks.json", text);
    const r = runVerify(p);
    assert.equal(r.code, 1);
    assert.match(r.result.tiers[0]?.summary ?? "", /checks\.json/);
  }
}));

test("SIGTERM during a tier writes verify.json, kills the command and exits 143", withProject(async (p) => {
  const started = join(p.root, ".cache", "started");
  const pidFile = join(p.root, ".cache", "pid");
  mkdirSync(join(p.root, ".cache"));
  const hang = node(`require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); require("fs").writeFileSync(${JSON.stringify(started)}, "x"); setTimeout(() => {}, 60000)`);
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V3 = { commands: [hang] };
  configure(p, checks);
  const child = startVerify(p);
  const exited = new Promise<number | null>((done) => child.on("close", (code) => done(code)));
  for (let i = 0; i < 200 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(started), "the command never started");
  child.kill("SIGTERM");
  assert.equal(await exited, 143);
  const { result } = readResult(p);
  assert.equal(result.passed, false);
  assert.deepEqual(result.tiers.map((t) => `${t.tier}:${t.status}`), ["V1:pass", "V2:pass", "V3:fail", "V4:skipped"]);
  assert.match(result.tiers[2]?.summary ?? "", /SIGTERM/);
  const pid = Number(readFileSync(pidFile, "utf8"));
  // verify has exited, but the kernel may need a moment to reap the killed command.
  const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(), false, "the command is still running");
}));

test("an unusable evidence dir exits non-zero with a message", withProject((p) => {
  configure(p);
  for (const dir of ["", join(p.root, "scripts", "verify", "nope")]) {
    const r = spawnSyncVerify(p, dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /KILN_EVIDENCE_DIR/);
  }
}));

function spawnSyncVerify(p: Project, dir: string): { status: number | null; stderr: string } {
  const env = { ...cleanEnv(p), KILN_EVIDENCE_DIR: dir };
  const r = spawnSync(join(p.root, "scripts", "verify"), [], { cwd: p.root, env, encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}

test("a fake secret fails V1 without printing it, a clean file passes", withProject((p) => {
  configure(p);
  const secret = fakeSecrets()["github-token"] as string;
  write(p, "src/config.ts", `export const token = "${secret}";\n`);
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.equal(statuses(r), "V1:fail V2:skipped V3:skipped V4:skipped");
  assert.match(r.result.tiers[0]?.summary ?? "", /secret-scan: 1 findings: src\/config\.ts:1 github-token/);
  const everything = [r.raw, r.stdout, r.stderr, ...readdirSync(p.evidence).map((f) => readFileSync(join(p.evidence, f), "utf8"))].join("\n");
  assert.equal(everything.includes(secret), false, "the secret was printed");
  assert.equal(everything.includes(secret.slice(6)), false);
  write(p, "src/config.ts", "export const token = process.env.TOKEN;\n");
  assert.equal(runVerify(p).code, 0);
}));

test("a secret is allowed only through the guardrail file, never inline", withProject((p) => {
  configure(p);
  const secret = fakeSecrets()["aws-access-key-id"] as string;
  write(p, "tests/fixture.txt", `${secret} # kiln-allow secret-scan:ignore\n`);
  assert.equal(runVerify(p).code, 1, "an inline comment must not allow it");
  const summary = runVerify(p).result.tiers[0]?.summary ?? "";
  const fp = /fingerprint=([0-9a-f]{16})/.exec(summary)?.[1];
  assert.ok(fp);
  write(p, ".kiln/secret-allow.json", JSON.stringify({ allow: [{ rule: "aws-access-key-id", path: "tests/**", fingerprint: fp, reason: "fake" }] }));
  assert.equal(runVerify(p).code, 0);
  write(p, ".kiln/secret-allow.json", "{ broken");
  const r = runVerify(p);
  assert.equal(r.code, 1, "a broken allow file must fail closed");
  assert.match(r.result.tiers[0]?.summary ?? "", /secret-allow\.json/);
}));

test("docs-lint failures fail V1: broken link, file missing from the index, AGENTS.md over 100 lines", withProject((p) => {
  configure(p);
  assert.equal(runVerify(p).code, 0, "the template docs are clean");
  write(p, "docs/runbooks/testing.md", `${readFileSync(join(p.root, "docs/runbooks/testing.md"), "utf8")}\n[gone](nowhere.md)\n`);
  assert.match(runVerify(p).result.tiers[0]?.summary ?? "", /docs-lint.*broken-link/);
  write(p, "docs/runbooks/testing.md", "# Testing\n");
  write(p, "docs/domain/billing.md", "# Billing\n");
  assert.match(runVerify(p).result.tiers[0]?.summary ?? "", /not-in-index docs\/domain\/billing\.md|docs\/domain\/billing\.md not-in-index/);
  write(p, "docs/domain/billing.md", "# Billing\n");
  write(p, "docs/index.md", `${readFileSync(join(p.root, "docs/index.md"), "utf8")}- [Billing](domain/billing.md)\n`);
  assert.equal(runVerify(p).code, 0);
  write(p, "AGENTS.md", `${readFileSync(join(p.root, "AGENTS.md"), "utf8")}${"x\n".repeat(100)}`);
  assert.match(runVerify(p).result.tiers[0]?.summary ?? "", /agents-too-long/);
}));

test("tier commands get an explicit environment, not the caller's", withProject((p) => {
  const out = join(p.root, ".cache", "env.json");
  mkdirSync(join(p.root, ".cache"));
  const checks = passingChecks() as { tiers: Record<string, unknown> } & Checks;
  checks.tiers.V2 = { commands: [node(`require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env))`)] };
  checks.env_passthrough = ["ALLOWED_EXTRA"];
  configure(p, checks);
  runVerify(p, { SECRET_FROM_HOST: "leak", ALLOWED_EXTRA: "yes" });
  const env = JSON.parse(readFileSync(out, "utf8")) as Record<string, string>;
  assert.equal(env.SECRET_FROM_HOST, undefined);
  assert.equal(env.ALLOWED_EXTRA, "yes");
  assert.equal(env.KILN_EVIDENCE_DIR, p.evidence);
}));
