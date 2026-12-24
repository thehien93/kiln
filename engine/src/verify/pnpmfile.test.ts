import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { describe as describeStage } from "./report.ts";

// A project that merely has a `.pnpmfile.cjs` (it changes nothing). The real pnpm writes its lockfile on the host; no dependency, so no network.
describe("a project that merely has a .pnpmfile.cjs: real pnpm, the engine's install environment", () => {
  let dir: string;
  const run = (args: string[], extraEnv: Record<string, string>) =>
    spawnSync("pnpm", [...args, "--ignore-workspace"], { cwd: dir, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: dir, CI: "true", ...extraEnv } });
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "kiln-pnpmfile-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", private: true }));
    writeFileSync(join(dir, ".pnpmfile.cjs"), "module.exports = { hooks: { readPackage(p) { return p; } } };\n");
    const made = run(["install"], {});
    assert.equal(made.status, 0, made.stderr + made.stdout);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("control: the lockfile records the pnpmfile checksum, and a frozen install that loads the pnpmfile passes", () => {
    assert.match(readFileSync(join(dir, "pnpm-lock.yaml"), "utf8"), /^pnpmfileChecksum: /m);
    assert.equal(run(["install", "--frozen-lockfile"], {}).status, 0);
  });

  test("with the pnpmfile off (the engine's env) the frozen install fails, and the reason names the pnpmfile and what to do", () => {
    const r = run(["install", "--frozen-lockfile"], { npm_config_ignore_scripts: "true", npm_config_ignore_pnpmfile: "true" });
    assert.notEqual(r.status, 0);
    const d = describeStage("install", { exitCode: r.status, timedOut: false, oomKilled: false, logTail: r.stdout + r.stderr });
    assert.equal(d.outcome, "failed");
    assert.match(d.reason, /Kiln does not run a project's \.pnpmfile\.cjs, so a project that has one cannot be graded\. Remove the pnpmfile and regenerate the lockfile/);
  });
});
