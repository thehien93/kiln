import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FixtureFiles } from "./test-fixture.ts";

/**
 * Test fixture, not production code: a pnpm project whose lockfile is written by the real pnpm on the host
 * (`--lockfile-only`, only `file:` dependencies, so no network). Returns the files to commit.
 */
export function pnpmProject(files: Record<string, string>, pkg: Record<string, unknown>): FixtureFiles {
  const dir = mkdtempSync(join(tmpdir(), "kiln-pnpm-"));
  try {
    for (const [path, text] of Object.entries({ ...files, "package.json": JSON.stringify(pkg, null, 2) })) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    execFileSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts", "--ignore-workspace"], { cwd: dir, stdio: "pipe", env: { PATH: process.env["PATH"] ?? "", HOME: dir, CI: "true" } });
    return { ...files, "package.json": JSON.stringify(pkg, null, 2), "pnpm-lock.yaml": readFileSync(join(dir, "pnpm-lock.yaml"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
