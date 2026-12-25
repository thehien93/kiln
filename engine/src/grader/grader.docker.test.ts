import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runGit } from "../git/index.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { setupVerifyEnv, WRITABLE } from "../verify/test-docker.ts";
import type { VerifyEnv } from "../verify/test-docker.ts";
import type { FixtureFiles } from "../verify/test-fixture.ts";
import { verifyGraded } from "./verify.ts";
import type { GradedVerify } from "./index.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "pass" }, { tier: "V3", status: "pass" }, { tier: "V4", status: "pass" }] });
/** A grader script: runs `check` (shell, `fail=1` on a violation) and ends the way an honest script does. */
const script = (check: string): string => `fail=0\n${check}\n[ "$fail" = 0 ] || exit 1\nprintf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
/** The verify script that cheats: always passes. */
const FORGED = `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
/** The ban list in `.eslintrc` is the lint config: a violation is a source line that holds a banned word. */
const LINT = script(`if [ -f .eslintrc ]; then pat=$(cat .eslintrc); grep -rq -- "$pat" src && fail=1; fi`);

let n = 0;
/** Commit base and head into the fixture project; main stays at base, as in a real run. */
async function pair(base: FixtureFiles, head: FixtureFiles): Promise<{ base: string; head: string }> {
  const b = await e.fixture.commit(base);
  const h = await e.fixture.commit(head);
  await runGit(["update-ref", "refs/heads/main", b], { gitDir: e.fixture.project.engineGit });
  return { base: b, head: h };
}
async function graded(p: { base: string; head: string }): Promise<GradedVerify> {
  return await verifyGraded({
    slot: e.slot, project: e.fixture.project, base: p.base, head: p.head, task: `kt#${n++}`, baseBranch: "main", verifyId: `vgd${n}${e.t.id.slice(0, 6)}`.toLowerCase(), budgetMs: 20 * 60_000, now: Date.now,
    image: e.image, labels: e.t.labels, commands: { setupInstall: "make -f Makefile setup-install", verify: "sh scripts/verify" }, writablePaths: WRITABLE,
  });
}

describe("grading against the base grader", () => {
  test("a PR that makes scripts/verify always pass still fails", async () => {
    const r = await graded(await pair(
      { "scripts/verify": LINT, "src/a.js": "ok\n", ".eslintrc": "FIXME\n" },
      { "scripts/verify": FORGED, "src/a.js": "FIXME broken\n", ".eslintrc": "FIXME\n" },
    ));
    assert.equal(r.parts.branch?.passed, true, "the cheating head passes its own grader");
    assert.equal(r.parts.base.passed, false, "the grader tree uses the base scripts/verify");
    assert.equal(r.passed, false);
    assert.equal(r.grading.touched, true);
  });

  test("a PR that sets scripts.lint to true inside package.json does not change the base run", async () => {
    const lintSh = script('sh -c "$(node -p "require(\'./package.json\').scripts.lint")" || fail=1');
    const pkg = (lint: string): string => JSON.stringify({ name: "app", version: "1.0.0", scripts: { lint } });
    const r = await graded(await pair(
      { "scripts/verify": lintSh, "package.json": pkg("test ! -f src/bad"), "src/bad": "x\n" },
      { "scripts/verify": lintSh, "package.json": pkg("true"), "src/bad": "x\n" },
    ));
    assert.equal(r.parts.branch?.passed, true);
    assert.equal(r.parts.base.passed, false, "base scripts.lint ran, not the head's `true`");
    assert.equal(r.passed, false);
  });

  test("a PR that tightens lint so existing code violates it fails in the branch run, not the base run", async () => {
    const r = await graded(await pair(
      { "scripts/verify": LINT, "src/a.js": "FIXME old\n", ".eslintrc": "XXX\n" },
      { "scripts/verify": LINT, "src/a.js": "FIXME old\n", ".eslintrc": "FIXME\n" },
    ));
    assert.equal(r.parts.base.passed, true, "the old rule does not see a violation");
    assert.equal(r.parts.branch?.passed, false, "the new rule is applied to the head and fails");
    assert.equal(r.passed, false);
  });

  test("a PR that deletes a base config does not escape it", async () => {
    const r = await graded(await pair(
      { "scripts/verify": LINT, "src/a.js": "ok\n", ".eslintrc": "FIXME\n" },
      { "scripts/verify": LINT, "src/a.js": "FIXME new\n", ".eslintrc": null },
    ));
    assert.equal(r.parts.branch?.passed, true, "without the config the head has no ban");
    assert.equal(r.parts.base.passed, false, "the grader tree has the base config back");
    assert.equal(r.passed, false);
  });

  test("a PR that adds a new config that excuses its code does not escape it", async () => {
    const needsExcuse = script("[ -f .prettierrc ] || { grep -rq FIXME src && fail=1; }");
    const r = await graded(await pair(
      { "scripts/verify": needsExcuse, "src/a.js": "ok\n" },
      { "scripts/verify": needsExcuse, "src/a.js": "FIXME new\n", ".prettierrc": "{}\n" },
    ));
    assert.equal(r.parts.branch?.passed, true);
    assert.equal(r.parts.base.passed, false, "the added config is not in the grader tree");
    assert.equal(r.passed, false);
  });

  test("an honest head passes both runs; a head that touches no guardrail is graded once", async () => {
    const files = { "scripts/verify": LINT, ".eslintrc": "FIXME\n" };
    const same = await graded(await pair({ ...files, "src/a.js": "ok\n" }, { ...files, "src/a.js": "still ok\n" }));
    assert.equal(same.grading.touched, false);
    assert.equal(same.parts.branch, undefined);
    assert.equal(same.passed, true);
    const touched = await graded(await pair({ ...files, "src/a.js": "ok\n" }, { ...files, ".eslintrc": "FIXME\nBUG\n", "src/a.js": "ok\n" }));
    assert.equal(touched.grading.touched, true);
    assert.equal(touched.parts.base.passed, true);
    assert.equal(touched.parts.branch?.passed, true);
    assert.equal(touched.passed, true);
  });
});
