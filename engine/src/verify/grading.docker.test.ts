import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { docker, runDocker } from "../workspace/docker-cli.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { VerifyInfraError } from "./errors.ts";
import type { VerifyReport } from "./run.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import { pnpmProject } from "./test-pnpm.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] });
const OK_EXIT = `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
const labelled = async (id: string): Promise<string> => (await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`])) + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`]));
const DEP = ["node_modules"];

/** Commit an install script and a verify script, run them, and return the report. `files` are extra committed files. */
async function grade(install: string, verify = OK_EXIT, over: Partial<Parameters<VerifyEnv["run"]>[0]> = {}, files: Record<string, string | [string, string]> = {}): Promise<VerifyReport> {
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
    for (const make of ["ln -s /etc node_modules", "echo x > node_modules"]) {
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

  test("a guarded head path that is a symlink refuses the head at export; nothing was created", async () => {
    const sha = await e.fixture.commit({ "tsconfig.json": ["120000", "/etc/passwd"] });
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
      await docker(["image", "rm", tag]);
    }
  });
});

describe("real pnpm: no pnpmfile, no lifecycle scripts, rebuild of the allowlist only", () => {
  const pkg = (name: string, script = `node -e "require('fs').writeFileSync(process.env.INIT_CWD + '/BUILT_${name.toUpperCase()}', '1')"`): Record<string, string> => ({
    [`vendor/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", scripts: { postinstall: script } }),
  });
  // pnpm 10 builds a dependency only when the head's own `onlyBuiltDependencies` allows it, so the head allows all three here:
  // nothing but the engine's environment stops their scripts at install, and the rebuild step is what builds the allowlisted ones.
  const project = (allowBuilds = true): Record<string, string> => ({
    ...pnpmProject({ ...pkg("alpha"), ...pkg("beta"), ...pkg("gamma", "exit 1") }, {
      name: "fx", version: "1.0.0", private: true, ...(allowBuilds ? { pnpm: { onlyBuiltDependencies: ["alpha", "beta", "gamma"] } } : {}),
      dependencies: { alpha: "file:./vendor/alpha", beta: "file:./vendor/beta", gamma: "file:./vendor/gamma" },
    }),
    ".pnpmfile.cjs": "const fs = require('fs'); module.exports = { hooks: { readPackage(p) { fs.writeFileSync('PNPMFILE_RAN', '1'); return p; } } };\n",
  });
  const check = (want: string): string => `${want}\n${OK_EXIT}`;

  test("install without --ignore-scripts: only the engine's env stops the dependency scripts and the head's .pnpmfile.cjs; rebuild builds alpha and not beta", async () => {
    const verify = check('test ! -e PNPMFILE_RAN || { echo pnpmfile ran; exit 1; }\ntest -e BUILT_ALPHA || { echo alpha not built; exit 1; }\ntest ! -e BUILT_BETA || { echo beta built; exit 1; }');
    const r = await grade("pnpm install --frozen-lockfile\n", verify, { rebuild: { manager: "pnpm", packages: ["alpha"] }, writablePaths: ["test-results"] }, project());
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("rule allow-builds: the allowlist is what decides, not the head's own onlyBuiltDependencies (absent here): alpha is built, beta is not", async () => {
    const verify = check('test -e BUILT_ALPHA || { echo alpha not built; exit 1; }\ntest ! -e BUILT_BETA || { echo beta built; exit 1; }');
    const r = await grade("pnpm install --frozen-lockfile\n", verify, { rebuild: { manager: "pnpm", packages: ["alpha"] } }, project(false));
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("control: without the engine's env the same install runs every script and the pnpmfile, so the test above can fail", async () => {
    const verify = check('test -e PNPMFILE_RAN && test -e BUILT_ALPHA && test -e BUILT_BETA || { echo "script or pnpmfile did not run"; exit 1; }');
    const r = await grade("env -u npm_config_ignore_scripts -u npm_config_ignore_pnpmfile pnpm install --no-frozen-lockfile || true\n", verify, {}, project());
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  test("a rebuild whose script fails is a failed grade at stage rebuild; an allowlist entry that is not a package name never reaches a command", async () => {
    const r = await grade("pnpm install --frozen-lockfile\n", OK_EXIT, { rebuild: { manager: "pnpm", packages: ["gamma"] } }, project());
    assert.equal(r.stage, "rebuild");
    assert.equal(r.outcome, "failed");
    await assert.rejects(grade("true\n", OK_EXIT, { rebuild: { manager: "pnpm", packages: ["--config.x=y"] } }), /not a package name/);
  });
});
