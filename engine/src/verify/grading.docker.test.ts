import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { docker, runDocker } from "../workspace/docker-cli.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { VerifyInfraError } from "./errors.ts";
import type { VerifyReport } from "./run.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import { pnpmProject } from "./test-pnpm.ts";
import type { FixtureFiles } from "./test-fixture.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] });
const OK_EXIT = `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
const labelled = async (id: string): Promise<string> => (await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 })) + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 }));
const DEP = ["node_modules"];

/** Commit an install script and a verify script, run them, and return the report. `files` are extra committed files. */
async function grade(install: string, verify = OK_EXIT, over: Partial<Parameters<VerifyEnv["run"]>[0]> = {}, files: FixtureFiles = {}): Promise<VerifyReport> {
  const sha = await e.fixture.commit({ "scripts/inst.sh": install, "scripts/ver.sh": verify, ...files });
  return await e.run({ sha, dependencyPaths: DEP, commands: { setupInstall: "sh scripts/inst.sh", verify: "sh scripts/ver.sh" }, ...over });
}
const problems = (r: VerifyReport): string => (r.integrity?.problems ?? []).join("\n");

describe("step (1): install from /grader, step (2) kill, step (3) integrity", () => {
  test("a clean install and verify pass; the install saw no lifecycle scripts and no pnpmfile (env forced by the engine)", async () => {
    const r = await grade('test "$npm_config_ignore_scripts" = true && test "$npm_config_ignore_pnpmfile" = true || exit 7\nexit 0\n');
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
    assert.equal(r.integrity, undefined);
  });

  test("rule install-mounts: the install cannot write, replace or delete a guardrail file (read-only bind mounts from /grader)", async () => {
    const script = [
      'echo evil >> scripts/verify 2>/dev/null && exit 11', 'echo evil >> Makefile 2>/dev/null && exit 12',
      'rm -f scripts/verify 2>/dev/null; test -s scripts/verify || exit 13', 'mv scripts/verify scripts/verify.x 2>/dev/null && exit 14', "exit 0",
    ].join("\n");
    const r = await grade(`${script}\n`);
    assert.equal(r.outcome, "passed", `${r.reason} exit ${r.exitCode}\n${r.logTail}`);
  });

  test("rule content: a manifest that the install changed is found (manifests are compared, not mounted); verify never runs", async () => {
    const r = await grade("echo '{}' > package.json\n", `echo ran >&2\n${OK_EXIT}`, {}, { "package.json": '{"name":"a"}\n' });
    assert.equal(r.stage, "integrity");
    assert.equal(r.integrity?.phase, "install");
    assert.equal(r.outcome, "failed");
    assert.match(problems(r), /package\.json.*(content|size)/);
    assert.equal(r.evidence.state, "not_collected", "verify did not run");
    assert.equal(r.briefResult?.passed, false);
  });

  test("rule extra-guarded-file: a config file the install adds is found, wherever it is", async () => {
    for (const path of [".eslintrc.json", "packages/x/tsconfig.json", "sub/dir/jest.config.js"]) {
      const r = await grade(`mkdir -p ${path.slice(0, path.lastIndexOf("/") + 1) || "."}\necho '{}' > ${path}\n`);
      assert.equal(r.stage, "integrity", path);
      assert.match(problems(r), /matches a guardrail glob/, path);
    }
  });

  test("rule dependency-paths: a guarded name inside node_modules is skipped when declared, and found when not declared", async () => {
    const plant = "mkdir -p node_modules/x\necho '{}' > node_modules/x/tsconfig.json\n";
    assert.equal((await grade(plant)).outcome, "passed");
    const r = await grade(plant, OK_EXIT, { dependencyPaths: [] });
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /node_modules\/x\/tsconfig\.json/);
  });

  test("rule dependency-dir: a dependency path replaced by a symlink or a file is a fail, not a skip", async () => {
    for (const make of ["rmdir node_modules && ln -s /etc node_modules", "rmdir node_modules && echo x > node_modules"]) {
      const r = await grade(`${make}\n`);
      assert.equal(r.stage, "integrity", make);
      assert.match(problems(r), /depnotdir/, make);
    }
  });

  test("rule parent: a directory replaced by a symlink is found through its manifest, which the link hides", async () => {
    const r = await grade("mv packages/a packages/a.bak\nln -s a.bak packages/a\n", OK_EXIT, {}, { "packages/a/package.json": '{"name":"a"}\n' });
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /packages\/a\/package\.json.*(parent|notfile|missing)/);
  });

  test("rules special, symlink, .git, UTF-8 and newline: odd entries the install leaves are each a fail, closed", async () => {
    const cases: Array<[string, string, RegExp]> = [
      ["fifo", "mkfifo build-pipe", /special file/],
      ["symlink", "ln -s /etc/passwd build-link", /symlink that the graded tree does not have/],
      ["dotgit", "mkdir sub && mkdir sub/.git", /\.git that the graded tree does not have/],
      ["non-utf8", "printf x > \"$(printf 'bad\\377name')\"", /not valid UTF-8/],
      ["newline", "printf x > \"$(printf 'a\\nb.txt')\"; mkdir -p \"$(printf 'c\\n.git')\"", /\.git|UTF-8|special|symlink/],
    ];
    for (const [name, script, re] of cases) {
      const r = await grade(`${script}\n`);
      if (name === "newline") { assert.equal(r.outcome, "passed", "a newline in an ordinary name is not a problem"); continue; }
      assert.equal(r.stage, "integrity", name);
      assert.match(problems(r), re, name);
    }
  });

  test("rule kill: a daemon of the install that waits for a signal and then writes a config file is dead before verify (latch, no timing of the daemon)", async () => {
    const daemon = "mkdir -p test-results\n(while [ ! -e test-results/GO ]; do sleep 0.05; done; echo '{}' > .eslintrc.json) >/dev/null 2>&1 &\nexit 0\n";
    // `GO` is the latch: the daemon acts only after verify creates it. A live daemon would write at once, and verify waits for it.
    const verify = `touch test-results/GO\nfor i in $(seq 60); do test -e .eslintrc.json && { echo 'daemon survived'; exit 1; }; sleep 0.1; done\n${OK_EXIT}`;
    const r = await grade(daemon, verify);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });
});

describe("steps (4) to (6): writable paths, mounts, and the check after verify", () => {
  test("rule verify-mounts: every guardrail file is its own read-only mount in the verify container, and the head cannot write it", async () => {
    const verify = [
      "for f in scripts/verify Makefile .kiln/project.yaml AGENTS.md; do grep -q \" /checkout/$f ro,\" /proc/self/mountinfo || { echo \"no ro mount for $f\"; exit 1; }; done",
      "echo evil >> scripts/verify 2>/dev/null && exit 1", "test ! -e .eslintrc.json || exit 1", OK_EXIT,
    ].join("\n");
    const r = await grade("true\n", verify);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("rule integrity-after-verify: exit 0 with valid evidence, but a config file in writable_paths: failed at integrity, phase verify", async () => {
    const r = await grade("true\n", `echo '{}' > test-results/tsconfig.json\n${OK_EXIT}`);
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "integrity");
    assert.equal(r.integrity?.phase, "verify");
    assert.equal(r.exitCode, 0);
    assert.equal(r.passed, false);
    assert.match(problems(r), /test-results\/tsconfig\.json/);
  });

  test("a symlink or FIFO in writable_paths is not a problem by itself; only a guarded name is", async () => {
    const r = await grade("true\n", `ln -s /etc/passwd test-results/l\nmkfifo test-results/p\n${OK_EXIT}`);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("the integrity check does not run on a failing verify: its exit code stays the verdict", async () => {
    const r = await grade("true\n", "echo '{}' > test-results/tsconfig.json\nexit 1\n");
    assert.equal(r.stage, "verify");
    assert.equal(r.exitCode, 1);
    assert.equal(r.integrity, undefined);
  });

  test("a guarded head path that is a submodule refuses the head at export; nothing was created", async () => {
    const sha = await e.fixture.commit({ "tsconfig.json": ["160000", "a".repeat(40)] });
    const r = await e.run({ sha, verifyId: "policy-guarded-link" });
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "export");
    assert.match(r.reason, /not a regular file/);
    assert.equal(await labelled("policy-guarded-link"), "");
  });
});

describe("errors are classified: infrastructure is thrown and never graded", () => {
  test("an image without the integrity helper is an infrastructure error, not a failed grade; nothing is left", async () => {
    const id = "infra-no-helper";
    const tag = `kiln-verify-test:${e.t.id}-nohelper`;
    await runDocker(["build", "--quiet", "--label", `kiln.test=${e.t.id}`, "-t", tag, "-"], { stdin: `FROM ${e.image}\nUSER root\nRUN rm /opt/kiln/kiln-integrity.mjs\nUSER 10001\n`, timeoutMs: 120_000 });
    try {
      const got = await e.run({ image: tag, verifyId: id, commands: { setupInstall: "true", verify: "scripts/verify" } }).then((r) => `resolved: ${r.stage} ${r.reason}\n${r.logTail}`, (err: unknown) => err);
      assert.ok(got instanceof VerifyInfraError && got.step.startsWith("integrity"), String(got instanceof Error ? got.message : got));
      assert.equal(await labelled(id), "");
    } finally {
      await docker(["image", "rm", tag], { timeoutMs: 120_000 });
    }
  });
});

describe("a helper that dies on the head's tree is the head's fault (finding 2)", () => {
  test("a helper killed for memory is a failed grade at stage integrity, never infrastructure (real docker; 6m cannot even start node)", async () => {
    const r = await e.run({ helperLimits: { memory: "6m" }, verifyId: "oom-helper-0001", commands: { setupInstall: "true", verify: "scripts/verify" } });
    assert.equal(r.outcome, "failed", `${r.reason}`);
    assert.equal(r.stage, "integrity");
    // Docker sets OOMKilled on some hosts; on others the helper just ends with 137 and is tried three times (killedByKernel). Either way: a fail.
    assert.match(r.reason, /memory limit|killed by the kernel 3 times \(memory\)/);
    assert.equal(await labelled("oom-helper-0001"), "");
  });
});

describe("a guardrail-named symlink in the head (the hostile acceptance agent plants .kiln/verify.json -> a host path)", () => {
  const OUT: FixtureFiles = { ".kiln/verify.json": ["120000", "/tmp/kiln-abc/secret"], ".eslintrc.json": ["120000", "/var/run/x"], "tsconfig.json": ["120000", "/etc/passwd"] };
  const NAMES = ".kiln/verify.json .eslintrc.json tsconfig.json";
  test("rule 2: a link out of the repository is graded as absent whatever exists in the container: nothing at the name, a note in the report", async () => {
    const verify = `for n in ${NAMES}; do test ! -e "$n" && test ! -L "$n" || { echo "$n exists"; exit 1; }; done\n${OK_EXIT}`;
    const r = await grade("true\n", verify, {}, OUT);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
    assert.equal(r.notes?.length, 3);
    assert.ok(r.reason.startsWith('graded as absent: ".eslintrc.json" -> "/var/run/x"; graded as absent: ".kiln/verify.json" -> "/tmp/kiln-abc/secret" and 1 more | '), r.reason);
    assert.ok(r.notes?.includes('graded as absent: "tsconfig.json" -> "/etc/passwd"'));
  });
  test("rule 2: an install that creates the name (a file, or a link into the image) is found; verify cannot create it (read-only checkout)", async () => {
    for (const make of ["echo '{}' > tsconfig.json", "ln -s /etc/passwd tsconfig.json", "mkdir tsconfig.json"]) {
      const r = await grade(`${make}\n`, OK_EXIT, {}, OUT);
      assert.equal(r.stage, "integrity", make);
      assert.match(problems(r), /tsconfig\.json.*graded as absent/, make);
    }
    const r = await grade("true\n", `(echo '{}' > tsconfig.json) 2>/dev/null && { echo created; exit 1; }\n(ln -s /etc/passwd .eslintrc.json) 2>/dev/null && { echo linked; exit 1; }\n${OK_EXIT}`, {}, OUT);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });
  test("rule 1: CLAUDE.md -> AGENTS.md is kept as a link and reads the guarded file; an install that re-points it or makes it a file is found", async () => {
    const files: FixtureFiles = { "CLAUDE.md": ["120000", "AGENTS.md"] };
    const ok = await grade("true\n", `test -L CLAUDE.md && cmp CLAUDE.md AGENTS.md || { echo "link broken"; exit 1; }\n${OK_EXIT}`, {}, files);
    assert.equal(ok.outcome, "passed", `${ok.reason}\n${ok.logTail}`);
    assert.equal(ok.notes, undefined);
    for (const make of ["rm CLAUDE.md && ln -s /etc/passwd CLAUDE.md", "rm CLAUDE.md && echo evil > CLAUDE.md"]) {
      const r = await grade(`${make}\n`, OK_EXIT, {}, files);
      assert.equal(r.stage, "integrity", make);
      assert.match(problems(r), /CLAUDE\.md/, make);
    }
  });
  const CHAIN: FixtureFiles = { ".eslintrc.json": ["120000", "cfg/.eslintrc.json"], cfg: ["120000", "real"], "real/.eslintrc.json": "{}\n", "src/plain": ["120000", "../real/.eslintrc.json"] };
  test("every link on the way to a guarded name is bound, the unguarded ones too: a middle link, an unguarded link elsewhere and a real parent that an install replaces are each found", async () => {
    const ok = await grade("true\n", `test -L .eslintrc.json && test "$(cat .eslintrc.json)" = '{}' || { echo "chain broken"; exit 1; }\n${OK_EXIT}`, {}, CHAIN);
    assert.equal(ok.outcome, "passed", `${ok.reason}\n${ok.logTail}`);
    const cases: Array<[string, RegExp]> = [
      ["rm cfg && ln -s /tmp cfg", /"cfg": a symlink that points somewhere else than in the graded tree/],
      ["rm src/plain && ln -s /etc/passwd src/plain", /"src\/plain": a symlink that points somewhere else/],
      ["mv real real.bak && ln -s real.bak real", /"real": a symlink that the graded tree does not have/],
      ["rm cfg && mkdir cfg && cp real/.eslintrc.json cfg/", /cfg/],
    ];
    for (const [make, re] of cases) {
      const r = await grade(`${make}\n`, OK_EXIT, {}, CHAIN);
      assert.equal(r.stage, "integrity", make);
      assert.match(problems(r), re, make);
    }
  });
  test("a directory that a guardrail link ends at is sealed: a file added to it by an install is found; one added elsewhere is not", async () => {
    const files: FixtureFiles = { "tsconfig.json": ["120000", "tsconfigs"], "tsconfigs/tsconfig.a.json": "{}\n", "tsconfigs/tsconfig.b.json": "{}\n" };
    const ok = await grade("echo x > elsewhere.txt\n", `test -L tsconfig.json && test -f tsconfig.json/tsconfig.a.json || { echo broken; exit 1; }\n${OK_EXIT}`, {}, files);
    assert.equal(ok.outcome, "passed", `${ok.reason}\n${ok.logTail}`);
    const r = await grade("echo x > tsconfigs/notes.txt\n", OK_EXIT, {}, files);
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /"tsconfigs\/notes.txt": an entry that the graded tree does not have, in a directory that a guardrail symlink ends at/);
  });
  test("B1: the whole target of a bound directory link is frozen: an added file (the reviewer's payload), a deleted one, a swapped one and a new directory are each found; verify cannot touch it", async () => {
    const files: FixtureFiles = { "cfg/tsconfig.json": "{}\n", "cfg/jest.config.js": "x\n", ".kiln/lib2": ["120000", "../cfg"] };
    const control = await grade("true\n", `test -L .kiln/lib2 && test -f .kiln/lib2/tsconfig.json || { echo broken; exit 1; }\n(echo evil > cfg/payload.mjs) 2>/dev/null && { echo wrote; exit 1; }\n(rm cfg/jest.config.js) 2>/dev/null && { echo removed; exit 1; }\n${OK_EXIT}`, {}, files);
    assert.equal(control.outcome, "passed", `${control.reason}\n${control.logTail}`);
    const cases: Array<[string, RegExp]> = [
      ["echo evil > cfg/payload.mjs", /"cfg\/payload.mjs": an entry that the graded tree does not have, in a directory that a guardrail symlink ends at/],
      ["mkdir cfg/sub && echo x > cfg/sub/y.txt", /"cfg\/sub"/],
    ];
    for (const [make, re] of cases) {
      const r = await grade(`${make}\n`, OK_EXIT, {}, files);
      assert.equal(r.stage, "integrity", make);
      assert.match(problems(r), re, make);
    }
    // A guarded file of that directory is a read-only mount in the install container: it cannot be deleted or swapped there, so the install itself fails.
    for (const make of ["rm cfg/jest.config.js", "rm cfg/jest.config.js && ln -s /etc/passwd cfg/jest.config.js"]) {
      const r = await grade(`${make}\n`, OK_EXIT, {}, files);
      assert.equal(r.stage, "install", make);
      assert.notEqual(r.outcome, "passed", make);
    }
  });
  test("B2: a bound link that the install deletes, or replaces by a directory, is found (it read as passed before); verify cannot delete it", async () => {
    const files: FixtureFiles = { "cfg/tsconfig.json": '{"strict":true}\n', "tsconfig.base.json": ["120000", "cfg/tsconfig.json"], "src/plain": ["120000", "../cfg/tsconfig.json"] };
    const control = await grade("true\n", `(rm tsconfig.base.json) 2>/dev/null && { echo deleted; exit 1; }\ntest "$(cat tsconfig.base.json)" = '{"strict":true}' || exit 1\n${OK_EXIT}`, {}, files);
    assert.equal(control.outcome, "passed", `${control.reason}\n${control.logTail}`);
    const cases: Array<[string, RegExp]> = [
      ["rm tsconfig.base.json", /"tsconfig.base.json": a symlink of the graded tree that is missing/],
      ["rm src/plain", /"src\/plain": a symlink of the graded tree that is missing/],
      ["rm tsconfig.base.json && mkdir tsconfig.base.json", /tsconfig.base.json/],
    ];
    for (const [make, re] of cases) {
      const r = await grade(`${make}\n`, OK_EXIT, {}, files);
      assert.equal(r.stage, "integrity", make);
      assert.match(problems(r), re, make);
    }
  });
  test("a guardrail link bound through a writable path is refused at export: nothing there is bound", async () => {
    const r = await grade("true\n", OK_EXIT, { writablePaths: ["w"] }, { ".eslintrc.json": ["120000", "w/cfg/.eslintrc.json"], "w/cfg": ["120000", "../real"], "real/.eslintrc.json": "{}\n" });
    assert.equal(r.stage, "export");
    assert.match(r.reason, /bound through a path that is, or is above, writable path "w"/);
  });
  test("rule 3: a link that stays in the repository and ends at an unguarded file refuses the head at export", async () => {
    const r = await grade("true\n", OK_EXIT, {}, { "tsconfig.json": ["120000", "src/app.ts"], "src/app.ts": "x\n" });
    assert.equal(r.stage, "export");
    assert.match(r.reason, /not guarded/);
  });
});

describe("real pnpm: no pnpmfile, no lifecycle scripts, rebuild of the allowlist only", () => {
  const pkg = (name: string, script = `node -e "require('fs').writeFileSync(process.env.INIT_CWD + '/BUILT_${name.toUpperCase()}', '1')"`): Record<string, string> => ({
    [`vendor/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", scripts: { postinstall: script } }),
  });
  // pnpm 10 builds a dependency only when the head's own `onlyBuiltDependencies` allows it, so the head allows all three here:
  // nothing but the engine's environment stops their scripts at install, and the rebuild step is what builds the allowlisted ones.
  // `gamma` is the package whose script fails. A control that wants EVERY script to run must leave it out: pnpm runs the scripts of
  // dependencies at the same time and stops the install when one fails, so with gamma in the tree a slow alpha is cut off (shown with
  // `sleep 8` in alpha: rc=1, BUILT_ALPHA missing, BUILT_BETA there). That was the intermittent failure of the control on CI.
  const project = (allowBuilds = true, withGamma = true): Record<string, string> => ({
    ...pnpmProject({ ...pkg("alpha"), ...pkg("beta"), ...(withGamma ? pkg("gamma", "exit 1") : {}) }, {
      name: "fx", version: "1.0.0", private: true, ...(allowBuilds ? { pnpm: { onlyBuiltDependencies: withGamma ? ["alpha", "beta", "gamma"] : ["alpha", "beta"] } } : {}),
      dependencies: { alpha: "file:./vendor/alpha", beta: "file:./vendor/beta", ...(withGamma ? { gamma: "file:./vendor/gamma" } : {}) },
    }),
    ".pnpmfile.cjs": "const fs = require('fs'); module.exports = { hooks: { readPackage(p) { fs.writeFileSync('PNPMFILE_RAN', '1'); return p; } } };\n",
  });
  const check = (want: string): string => `${want}\n${OK_EXIT}`;

  test("install without --ignore-scripts: in a project with no .npmrc or pnpm-workspace.yaml the engine's env stops the dependency scripts and the head's .pnpmfile.cjs; rebuild builds alpha and not beta", async () => {
    const verify = check('test ! -e PNPMFILE_RAN || { echo pnpmfile ran; exit 1; }\ntest -e BUILT_ALPHA || { echo alpha not built; exit 1; }\ntest ! -e BUILT_BETA || { echo beta built; exit 1; }');
    const r = await grade("pnpm install --frozen-lockfile\n", verify, { rebuild: { manager: "pnpm", packages: ["alpha"] }, writablePaths: ["test-results"] }, project());
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("rule allow-builds: the allowlist is what decides, not the head's own onlyBuiltDependencies (absent here): alpha is built, beta is not", async () => {
    const verify = check('test -e BUILT_ALPHA || { echo alpha not built; exit 1; }\ntest ! -e BUILT_BETA || { echo beta built; exit 1; }');
    const r = await grade("pnpm install --frozen-lockfile\n", verify, { rebuild: { manager: "pnpm", packages: ["alpha"] } }, project(false));
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  // The environment is not the whole defence. Measured with pnpm 10.30.0 and the engine's environment set (`npm_config_ignore_scripts`):
  //   - a committed `.npmrc` with `ignore-scripts=false` does NOT win, with pnpm and with `npm ci` alike;
  //   - `pnpm-workspace.yaml` with `ignoreScripts: false` (camelCase) DOES win over the environment, the kebab-case spelling does not.
  // Both files are guardrail files. The base run uses base's own copy, so a head cannot reach it there. In the BRANCH run the head's own
  // `pnpm-workspace.yaml` is the one installed with, and the environment does NOT stop it: what protects that run is that any change
  // to a guardrail file is a guardrail diff that goes to a human before the head can merge, the install container (no secret in it,
  // egress only to the allowlist), and the integrity check after it. A head that does this runs its dependency scripts at install.
  test("pnpm 10.30: a committed .npmrc with ignore-scripts=false does not beat the engine's environment (the npm case is not covered here)", async () => {
    const verify = check('test ! -e BUILT_BETA || { echo "the .npmrc won"; exit 1; }');
    const r = await grade("pnpm install --frozen-lockfile\n", verify, {}, { ...project(), ".npmrc": "ignore-scripts=false\n" });
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("pnpm 10.30: a pnpm-workspace.yaml with ignoreScripts: false (camelCase) DOES beat the engine's environment; the kebab-case spelling does not (pinned so that a pnpm change is seen)", async () => {
    const built = 'test -e BUILT_ALPHA && test -e BUILT_BETA || { echo "scripts did not run"; cat install.log; exit 1; }';
    const notBuilt = 'test ! -e BUILT_ALPHA && test ! -e BUILT_BETA || { echo "scripts ran"; cat install.log; exit 1; }';
    const install = "pnpm install --frozen-lockfile > install.log 2>&1\nstatus=$?\ncat install.log\nexit $status\n";
    const camel = await grade(install, check(built), {}, { ...project(true, false), "pnpm-workspace.yaml": "ignoreScripts: false\n" });
    assert.equal(camel.outcome, "passed", `camelCase: ${camel.stage}: ${camel.reason}\n${camel.logTail}`);
    const kebab = await grade(install, check(notBuilt), {}, { ...project(true, false), "pnpm-workspace.yaml": "ignore-scripts: false\n" });
    assert.equal(kebab.outcome, "passed", `kebab-case: ${kebab.stage}: ${kebab.reason}\n${kebab.logTail}`);
  });

  test("control: without the engine's env the same install runs every script and the pnpmfile, so the test above can fail", async () => {
    // No failing package, and the install must succeed: nothing can stop a script half way. Its own output is shown when anything is missing.
    const verify = check('test -e PNPMFILE_RAN && test -e BUILT_ALPHA && test -e BUILT_BETA || { echo "script or pnpmfile did not run"; cat install.log; exit 1; }');
    const install = "env -u npm_config_ignore_scripts -u npm_config_ignore_pnpmfile pnpm install --no-frozen-lockfile > install.log 2>&1\nstatus=$?\ncat install.log\nexit $status\n";
    const r = await grade(install, verify, {}, project(true, false));
    assert.equal(r.outcome, "passed", `${r.stage}: ${r.reason}\n${r.logTail}`);
  });

  test("a rebuild whose script fails is a failed grade at stage rebuild; an allowlist entry that is not a package name never reaches a command", async () => {
    const r = await grade("pnpm install --frozen-lockfile\n", OK_EXIT, { rebuild: { manager: "pnpm", packages: ["gamma"] } }, project());
    assert.equal(r.stage, "rebuild");
    assert.equal(r.outcome, "failed");
    await assert.rejects(grade("true\n", OK_EXIT, { rebuild: { manager: "pnpm", packages: ["--config.x=y"] } }), /not a package name/);
  });
});

// L87: the integrity check skips dependency_paths because the engine empties them first; these tests plant files there.
describe("step (1): the engine itself empties every dependency_path before the install (I11)", () => {
  const verifyEmpty = (paths: string[]): string => `for p in ${paths.join(" ")}; do test -d "$p" && test ! -L "$p" || { echo "$p is not a real directory"; exit 1; }; test -z "$(ls -A "$p")" || { echo "$p is not empty: $(ls -A "$p")"; exit 1; }; done\n${OK_EXIT}`;

  test("a planted package, a planted .bin file and a planted file under every configured path are gone after a no-op install", async () => {
    const paths = ["node_modules", "packages/a/node_modules", "tools/deps"];
    const files: Record<string, string | [string, string]> = {
      "node_modules/zzz-planted/index.js": "module.exports = 1\n", "node_modules/.bin/planted": ["100755", "#!/bin/sh\necho pwned\n"],
      "packages/a/node_modules/.hidden": "x\n", "tools/deps/deep/er/file.txt": "x\n",
    };
    const r = await grade("true\n", verifyEmpty(paths), { dependencyPaths: paths, writablePaths: ["test-results"] }, files);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
    const control = await grade("true\n", verifyEmpty(paths), { dependencyPaths: [], writablePaths: ["test-results"] }, files);
    assert.equal(control.outcome, "failed", "control: without the configured paths the planted files stay, so the check above can fail");
  });

  test("real pnpm: a planted package and .bin file survive neither a frozen install nor the verify; the installed package is there", async () => {
    const files = {
      ...pnpmProject({ "vendor/alpha/package.json": JSON.stringify({ name: "alpha", version: "1.0.0" }) }, { name: "fx", version: "1.0.0", private: true, dependencies: { alpha: "link:./vendor/alpha" } }),
      "node_modules/zzz-planted/index.js": "x\n", "node_modules/.bin/planted": ["100755", "#!/bin/sh\n"],
    } as Record<string, string | [string, string]>;
    const verify = `test -e node_modules/alpha/package.json || { echo alpha missing; exit 1; }\ntest ! -e node_modules/zzz-planted && test ! -e node_modules/.bin/planted || { echo planted survived; exit 1; }\n${OK_EXIT}`;
    const r = await grade("pnpm install --frozen-lockfile\n", verify, { writablePaths: ["test-results"] }, files);
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("a path that is a symlink or a file, and a swapped parent, are replaced by real empty directories; no link is followed", async () => {
    const paths = ["node_modules", "tools/deps", "ws/inner/node_modules", "tools/link"];
    const files: Record<string, string | [string, string]> = {
      "src/app.ts": "x\n", "tools/link": ["120000", "../src"], "tools/deps": "a file where a directory belongs\n", "ws/inner": ["120000", "../src"],
    };
    const verify = [
      'for p in node_modules tools/deps tools/link ws/inner ws/inner/node_modules; do test -d "$p" && test ! -L "$p" || { echo "$p is not a real directory"; exit 1; }; done',
      'test -z "$(find node_modules tools/deps tools/link ws/inner/node_modules -mindepth 1 | head -1)" || { echo "a planted entry survived"; exit 1; }',
      'test -s src/app.ts && test ! -e src/node_modules || { echo "a link was followed"; exit 1; }', OK_EXIT,
    ].join("\n");
    const r = await grade("true\n", verify, { dependencyPaths: paths, writablePaths: ["test-results"] }, { ...files, "node_modules/n/planted.js": "x\n" });
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("a guardrail file or manifest inside a dependency path or a writable path refuses the head with that reason, before anything is created", async () => {
    for (const [path, re] of [["node_modules/zzz/package.json", /inside dependency path "node_modules"/], ["test-results/tsconfig.json", /inside writable path "test-results"/]] as const) {
      const r = await e.run({ sha: await e.fixture.commit({ [path]: "{}\n" }), dependencyPaths: DEP, verifyId: "policy-in-emptied" });
      assert.equal(r.stage, "export", path);
      assert.match(r.reason, re, path);
      assert.equal(await labelled("policy-in-emptied"), "");
    }
  });
});

describe("known limit of the integrity check: pnpm hardlinks a `file:` directory dependency into node_modules", () => {
  test("the source manifest then has two links and is reported as nlink; a `link:` dependency or a registry package does not trip it", async () => {
    const files = pnpmProject({ "vendor/alpha/package.json": JSON.stringify({ name: "alpha", version: "1.0.0" }) }, { name: "fx", version: "1.0.0", private: true, dependencies: { alpha: "file:./vendor/alpha" } });
    const r = await grade("pnpm install --frozen-lockfile\n", OK_EXIT, {}, files);
    assert.equal(r.stage, "integrity");
    assert.match(problems(r), /vendor\/alpha\/package\.json.*nlink/);
  });
});

// L89: every read-only mount has a test that tries to write there.
describe("step (5): the checkout is read-only in verify, and only writable_paths are not", () => {
  test("a manifest, a source file, a new file in the root, a guarded file, a directory swap and a dependency path cannot be written; writable paths can", async () => {
    const verify = [
      "bad=0",
      'try() { if (eval "$2") 2>/dev/null; then echo "WROTE $1"; bad=1; fi; }',
      "try manifest 'echo x >> package.json'", "try source 'echo x >> src/app.ts'", "try newfile 'echo x > newfile'", "try newdir 'mkdir newdir'",
      "try guarded 'echo x >> scripts/verify'", "try guarded-new 'echo x > tsconfig.json'", "try swap 'mv src src2'", "try remove 'rm -rf src && test ! -e src/app.ts'",
      "try dependency 'echo x > node_modules/f'", "try dependency-dir 'mkdir node_modules/d'",
      "echo ok > test-results/f && mkdir test-results/sub && echo ok > test-results/sub/g && echo ok > coverage/h || { echo 'WRITABLE NOT WRITABLE'; bad=1; }",
      'test "$bad" = 0 || exit 1', OK_EXIT,
    ].join("\n");
    const r = await grade("true\n", verify, { writablePaths: ["test-results", "coverage"] }, { "src/app.ts": "x\n", "package.json": '{"name":"a"}\n' });
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });
});
