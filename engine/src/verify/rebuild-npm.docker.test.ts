import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import type { VerifyReport } from "./run.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import type { FixtureFiles } from "./test-fixture.ts";

// The npm rebuild in the real verify image: the guard (kiln-rebuild-guard.mjs) runs before `npm rebuild`, so an alias under a listed name is
// refused and the script of the package behind it never runs (file: sources, so no registry). Probed against the real npm in rebuild-forms.test.ts.
let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] });
const built = (name: string): string => `require('fs').writeFileSync(process.env.INIT_CWD + '/BUILT_${name.toUpperCase()}', '1')`;
const pkg = (name: string): Record<string, string> => ({ [`vendor/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", scripts: { postinstall: `node -e "${built(name)}"` } }) });

/** An npm project with file: dependencies, its lockfile made by the real npm on the host (no network). */
function npmProject(files: Record<string, string>, dependencies: Record<string, string>): FixtureFiles {
  const dir = mkdtempSync(join(tmpdir(), "kiln-npm-"));
  const all = { ...files, "package.json": JSON.stringify({ name: "fx", version: "1.0.0", private: true, dependencies }) };
  try {
    for (const [p, t] of Object.entries(all)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); }
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: dir, stdio: "pipe", env: { PATH: process.env["PATH"] ?? "", HOME: dir, CI: "true" } });
    return { ...all, "package-lock.json": readFileSync(join(dir, "package-lock.json"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function grade(files: FixtureFiles, verify: string): Promise<VerifyReport> {
  const script = `${verify}\nprintf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
  const sha = await e.fixture.commit({ "scripts/inst.sh": "npm ci\n", "scripts/ver.sh": script, ...files });
  return await e.run({
    sha, dependencyPaths: ["node_modules"], commands: { setupInstall: "sh scripts/inst.sh", verify: "sh scripts/ver.sh" },
    rebuild: { manager: "npm", packages: ["alpha"] }, installTimeoutMs: 5 * 60_000, rebuildTimeoutMs: 5 * 60_000,
  });
}

describe("npm rebuild through the guard, in the verify image", () => {
  test("control: the listed package is built and the unlisted one is not", async () => {
    const r = await grade(npmProject({ ...pkg("alpha"), ...pkg("zeta") }, { alpha: "file:./vendor/alpha", zeta: "file:./vendor/zeta" }),
      "test -e BUILT_ALPHA || { echo alpha not built; exit 1; }\ntest ! -e BUILT_ZETA || { echo zeta built; exit 1; }");
    assert.equal(r.outcome, "passed", `${r.stage}: ${r.reason}\n${r.logTail}`);
  });

  test("another package aliased under the listed name is refused at the rebuild stage, and its script does not run", async () => {
    const r = await grade(npmProject({ ...pkg("zeta") }, { alpha: "file:./vendor/zeta" }), "exit 0");
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "rebuild");
    assert.equal(r.exitCode, 87);
    assert.match(r.logTail, /"alpha" in node_modules is "zeta"/);
  });
});
