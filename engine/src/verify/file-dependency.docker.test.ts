import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import type { VerifyReport } from "./run.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import { pnpmProject } from "./test-pnpm.ts";
import type { FixtureFiles } from "./test-fixture.ts";

// Issue #150. pnpm hard-links a `file:` directory dependency from its source, so the source file has a second link and the integrity
// check (which refuses any guarded or manifest file with more than one link) refuses an honest project. Probed in the verify image with
// pnpm 10.30: neither `package-import-method=copy` nor a store on another filesystem removes that link, so the engine cannot install
// without it and the refusal stays, with its cause named (integrity.ts CAUSE). The rule is not loosened (L148): the same check still
// refuses a real hard link to a guarded file.
let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] });
const OK_EXIT = `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
const CAUSE = /second hard link; pnpm makes one for a "file:" directory dependency, so use a "link:" or workspace dependency instead/;

async function grade(install: string, files: FixtureFiles): Promise<VerifyReport> {
  const sha = await e.fixture.commit({ "scripts/inst.sh": install, "scripts/ver.sh": OK_EXIT, ...files });
  return await e.run({ sha, dependencyPaths: ["node_modules"], commands: { setupInstall: "sh scripts/inst.sh", verify: "sh scripts/ver.sh" } });
}
const problems = (r: VerifyReport): string => (r.integrity?.problems ?? []).join("\n");
const project = (dep: string): FixtureFiles =>
  pnpmProject({ "vendor/alpha/package.json": JSON.stringify({ name: "alpha", version: "1.0.0" }) }, { name: "fx", version: "1.0.0", private: true, dependencies: { alpha: dep } });

describe("a file: dependency and hard links", () => {
  test("the honest project is refused at the integrity check, and the refusal names the cause", async () => {
    const r = await grade("pnpm install --frozen-lockfile\n", project("file:./vendor/alpha"));
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /vendor\/alpha\/package\.json.*: nlink/);
    assert.match(problems(r), CAUSE);
    assert.match(r.reason, CAUSE, "the cause is in the reason the owner reads");
  });

  test("pinned: `package-import-method=copy` and a store on another filesystem do not remove the link (when pnpm changes this, this test goes red: then the engine can set it and the refusal can go)", async () => {
    const install = "npm_config_package_import_method=copy npm_config_store_dir=/home/kiln/.pnpm-store pnpm install --frozen-lockfile\n";
    const r = await grade(install, project("file:./vendor/alpha"));
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /vendor\/alpha\/package\.json.*: nlink/);
  });

  test("a `link:` dependency does not trip the check: the honest alternative that the message names", async () => {
    const r = await grade("pnpm install --frozen-lockfile\n", project("link:./vendor/alpha"));
    assert.equal(r.outcome, "passed", `${r.stage}: ${r.reason}\n${r.logTail}`);
  });

  test("the same setup with a real hard link to a guarded manifest (compared, not mounted) is refused too (the rule is not loosened)", async () => {
    const r = await grade("mkdir -p node_modules && ln package.json node_modules/alias.json\n", { "package.json": '{"name":"fx"}\n' });
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /package\.json.*: nlink/);
  });

  test("a hard link to a guardrail file that is mounted read-only cannot even be made: the install fails", async () => {
    const r = await grade("mkdir -p node_modules && ln tsconfig.json node_modules/alias.json\n", { "tsconfig.json": "{}\n" });
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "install");
  });
});
