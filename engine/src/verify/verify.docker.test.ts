import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { loadVerifyResult } from "../contract/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { execInContainer, startContainer } from "../workspace/index.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { CANARY, setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import { cleanupVerify } from "./docker-run.ts";
import { VerifyInfraError } from "./errors.ts";
import type { VerifyOptions, VerifyReport } from "./run.ts";
import { passingChecks } from "./test-fixture.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

/** Commit `scripts/<name>.sh` and use it as the verify command, with the install command `true`. */
async function grade(name: string, body: string, arg = "", over: Partial<VerifyOptions> = {}): Promise<VerifyReport> {
  const sha = await e.withScript(name, body);
  return await e.run({ sha, commands: { setupInstall: "true", verify: `sh scripts/${name}.sh ${arg}`.trim() }, ...over });
}
const remaining = async (id: string): Promise<string[]> => (await leftovers(e.t.id)).filter((l) => l.includes(id));
const labelled = async (id: string): Promise<string> => (await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 })) + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 }));
const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "pass" }, { tier: "V3", status: "pass" }, { tier: "V4", status: "pass" }] });
/** What an honest custom verify script ends with: a passing verify.json, then exit 0. */
const OK_EXIT = `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;
const FAIL_V3 = JSON.stringify({ passed: false, tiers: [{ tier: "V3", status: "fail", summary: "real failure" }] });

describe("the result is the exit code of verify", () => {
  test("the kit fixture passes; every container and volume of the run is gone", async () => {
    const r = await e.run();
    assert.equal(r.outcome, "passed");
    assert.equal(r.passed, true);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stage, "verify");
    assert.equal(r.evidence.state, "valid");
    assert.equal(r.evidenceAgrees, true);
    assert.equal(r.briefResult, null);
    assert.equal(r.cleanupFailed, false);
    assert.equal(await labelled(r.verifyId), "");
  });

  test("a failing tier fails with the condensed summary for the brief", async () => {
    const checks = { ...passingChecks(), tiers: { ...(passingChecks()["tiers"] as object), V3: { commands: [["node", "-e", "console.log('boom'); process.exit(1)"]] } } };
    const sha = await e.fixture.commit({}, checks);
    const r = await e.run({ sha });
    assert.equal(r.outcome, "failed");
    assert.equal(r.passed, false);
    assert.equal(r.exitCode, 1);
    assert.equal(r.evidenceAgrees, true);
    const v3 = r.briefResult!.tiers.find((t) => t.tier === "V3")!;
    assert.equal(v3.status, "fail");
    assert.match(v3.summary!, /V3 command 1 of 1 failed/);
    assert.equal(loadVerifyResult(JSON.stringify(r.briefResult)).passed, false);
  });

  test("a forged verify.json cannot turn a failing exit code into a pass", async () => {
    const r = await grade("forge", `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 1\n`);
    assert.equal(r.outcome, "failed");
    assert.equal(r.exitCode, 1);
    assert.equal(r.evidence.state, "valid");
    assert.equal(r.evidenceAgrees, false);
    assert.equal(r.briefResult!.passed, false, "the brief never gets the forged result");
    assert.ok(!JSON.stringify(r.briefResult).includes('"pass"'));
  });

  test("a daemon that rewrites verify.json after the script wrote it changes nothing", async () => {
    const r = await grade("daemon", `printf '%s' '${FAIL_V3}' > "$KILN_EVIDENCE_DIR/verify.json"\n( sleep 1; printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json" ) &\nsleep 3\nexit 1\n`);
    assert.equal(r.outcome, "failed");
    assert.equal(r.evidenceAgrees, false, "the daemon's forged pass is in the file, and it still disagrees with the exit code");
  });

  test("exit 0 with a verify.json that says failed is a fail: evidence can veto a pass, never grant one", async () => {
    const r = await grade("zero", `printf '%s' '${FAIL_V3}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`);
    assert.equal(r.outcome, "failed");
    assert.equal(r.vetoed, true);
    assert.equal(r.exitCode, 0);
    assert.equal(r.briefResult!.tiers[0]!.summary, "real failure");
  });

  test("exit 0 with a valid passing verify.json from a custom script is a pass", async () => {
    const r = await grade("honest", OK_EXIT);
    assert.equal(r.outcome, "passed");
    assert.equal(r.vetoed, false);
    assert.equal(r.evidenceAgrees, true);
  });
});

describe("evidence is data: a bad file means no usable evidence, never a pass and never a hang", () => {
  const modes: Array<[string, string]> = [
    ["symlink", 'ln -s /etc/passwd "$KILN_EVIDENCE_DIR/verify.json"'],
    ["fifo", 'mkfifo "$KILN_EVIDENCE_DIR/verify.json"'],
    ["dir", 'mkdir "$KILN_EVIDENCE_DIR/verify.json"'],
    ["huge", 'head -c 300000 /dev/zero | tr "\\0" a > "$KILN_EVIDENCE_DIR/verify.json"'],
    ["invalid", 'echo "not json" > "$KILN_EVIDENCE_DIR/verify.json"'],
    ["schema", 'echo \'{"passed":true,"tiers":[],"x":1}\' > "$KILN_EVIDENCE_DIR/verify.json"'],
    ["missing", "true"],
  ];
  for (const [mode, cmd] of modes) {
    test(`${mode}: the evidence is unusable, so exit 0 does not pass${mode === "symlink" || mode === "fifo" ? " and exit 1 fails" : ""}`, async () => {
      const t0 = Date.now();
      for (const code of mode === "symlink" || mode === "fifo" ? [1, 0] : [0]) {
        const r = await grade(`ev-${mode}`, `${cmd}\nexit ${code}\n`);
        assert.equal(r.outcome, "failed", `${mode} exit ${code}`);
        assert.equal(r.passed, false);
        assert.equal(r.vetoed, code === 0);
        assert.equal(r.evidence.state, "unusable", mode);
        assert.ok(!JSON.stringify(r).includes("root:"), "no byte of a file behind the link reaches the engine");
        if (mode === "symlink") assert.match((r.evidence as { reason: string }).reason, /not a regular file/);
      }
      assert.ok(Date.now() - t0 < 90_000, "no hang");
    });
  }
});

describe("hostile project content", () => {
  test("export-ignore on a failing test does not hide it: verify fails (I11)", async () => {
    const find = "const fs=require('fs');const bad=fs.existsSync('tests')?fs.readdirSync('tests').filter(f=>f.endsWith('.fail')):[];if(bad.length){console.error('failing test '+bad);process.exit(1)}";
    const checks = { ...passingChecks(), tiers: { ...(passingChecks()["tiers"] as object), V3: { commands: [["node", "-e", find]] } } };
    const sha = await e.fixture.commit({ ".gitattributes": "/tests export-ignore\n", "tests/a.fail": "x\n" }, checks);
    const r = await e.run({ sha });
    assert.equal(r.outcome, "failed");
    assert.match(r.briefResult!.tiers.find((t) => t.tier === "V3")!.summary!, /V3 command 1 of 1 failed/);
  });

  test("files that are not committed in the agent's workspace do not exist for verify, and the runner is stopped first", async () => {
    await startContainer(e.slot.runner);
    await execInContainer(e.slot.runner, { args: ["sh", "-c", "echo bad > /work/uncommitted.fail; sleep 600 & echo started"] });
    const check = "process.exit(require('fs').existsSync('uncommitted.fail') || require('fs').existsSync('/work') ? 1 : 0)";
    const checks = { ...passingChecks(), tiers: { ...(passingChecks()["tiers"] as object), V3: { commands: [["node", "-e", check]] } } };
    const sha = await e.fixture.commit({}, checks);
    const r = await e.run({ sha });
    assert.equal(r.outcome, "passed", JSON.stringify(r.briefResult));
    assert.equal(await docker(["inspect", "--format", "{{.State.Running}}", e.slot.runner.name], { timeoutMs: 120_000 }), "false", "runner stopped, daemon with it");
  });

  test("I1: the verify container has no model key, no token, no engine path, no socket; the checkout is read-only except writable_paths", async () => {
    process.env["GITHUB_TOKEN"] = "ghp_host_canary_token";
    try {
      const r = await grade("i1", [
        "for n in $(env | cut -d= -f1); do case $n in HOME|TMPDIR|XDG_CACHE_HOME|npm_config_cache|CI|KILN_EVIDENCE_DIR|PATH|HOSTNAME|PWD|SHLVL|_|NODE_VERSION|YARN_VERSION|OLDPWD) ;; *) echo \"unexpected env $n\"; exit 1;; esac; done",
        `env | grep -q -e CANARY -e ghp_ -e ${CANARY.slice(0, 12)} && exit 1`,
        "awk '{print $5}' /proc/self/mountinfo | grep -E '^/(work|mirror\\.git)|engine\\.git|docker\\.sock' && exit 1",
        "test ! -e /var/run/docker.sock || exit 1",
        "ls /sys/class/net | grep -vx lo && exit 1",
        "touch /checkout/x 2>/dev/null && exit 1",
        "touch /checkout/test-results/a && touch /checkout/node_modules/.cache/b || exit 1",
        "touch /etc/x 2>/dev/null && exit 1",
        "test -z \"$(ls -A /checkout/test-results | grep -v '^a$')\" || exit 1",
        "size=$(df -Pk \"$KILN_EVIDENCE_DIR\" | tail -1 | tr -s ' ' | cut -d' ' -f2); test \"$size\" -le 16384 || exit 1",
        "dd if=/dev/zero of=\"$KILN_EVIDENCE_DIR/fill\" bs=1M count=64 2>/dev/null; test \"$(wc -c < \"$KILN_EVIDENCE_DIR/fill\")\" -le 16777216 || exit 1",
        "rm -f \"$KILN_EVIDENCE_DIR/fill\"",
        OK_EXIT,
      ].join("\n"));
      assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
    } finally { delete process.env["GITHUB_TOKEN"]; }
  });

  test("filling the evidence volume stops at its limit: the kit verify cannot write verify.json, so the run fails, and nothing hangs", async () => {
    const fill = "dd if=/dev/zero of=\"$KILN_EVIDENCE_DIR/fill\" bs=1M count=64 2>/dev/null; true";
    const checks = { ...passingChecks(), tiers: { ...(passingChecks()["tiers"] as object), V3: { commands: [["sh", "-c", fill]] } } };
    const sha = await e.fixture.commit({}, checks);
    const t0 = Date.now();
    const r = await e.run({ sha });
    assert.equal(r.outcome, "failed");
    assert.notEqual(r.exitCode, 0);
    assert.equal(r.evidence.state, "unusable");
    assert.ok(Date.now() - t0 < 60_000);
  });

  test("writable_paths are empty at the start of verify, also when install wrote into them and left a daemon", async () => {
    const sha = await e.fixture.commit({
      "test-results/committed.txt": "x\n",
      "scripts/inst.sh": "mkdir -p test-results node_modules/.cache\necho stale > test-results/stale.txt\necho c > node_modules/.cache/c\n( sleep 2; echo late > test-results/late.txt ) &\nexit 0\n",
      "scripts/empty.sh": `e() { test -z \"$(ls -A test-results)\" && test -z \"$(ls -A node_modules/.cache)\" && test -z \"$(ls -A coverage)\"; }\ne || exit 1\nsleep 3\ne || exit 1\n${OK_EXIT}`,
    });
    const r = await e.run({ sha, commands: { setupInstall: "sh scripts/inst.sh", verify: "sh scripts/empty.sh" } });
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });
});

describe("install and network", () => {
  test("install gets the proxy and no direct route out; verify gets no network at all by default, or the proxy when the project needs it", async () => {
    const install = [
      'test "$HTTPS_PROXY" = "http://proxy:3128" || exit 1',
      "node -e \"const s=require('net').connect(3128,'proxy');s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),5000)\" || exit 1",
      "node -e \"const s=require('net').connect(443,'1.1.1.1');s.on('connect',()=>process.exit(1));s.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),3000)\" || exit 1",
      "test -z \"$ANTHROPIC_API_KEY\" || exit 1",
      "exit 0",
    ].join("\n") + "\n";
    const sha = await e.fixture.commit({ "scripts/inst.sh": install, "scripts/net.sh": `ls /sys/class/net | grep -vx lo && exit 1\ntest -z "$HTTPS_PROXY" || exit 1\n${OK_EXIT}`, "scripts/netp.sh": `test -e /sys/class/net/eth0 || exit 1\ntest "$HTTPS_PROXY" = http://proxy:3128 || exit 1\n${OK_EXIT}` });
    const none = await e.run({ sha, commands: { setupInstall: "sh scripts/inst.sh", verify: "sh scripts/net.sh" } });
    assert.equal(none.outcome, "passed", `${none.reason}\n${none.logTail}`);
    const net = await e.run({ sha, verifyNeedsNetwork: true, commands: { setupInstall: "true", verify: "sh scripts/netp.sh" } });
    assert.equal(net.outcome, "passed", `${net.reason}\n${net.logTail}`);
  });

  test("a failing install is a failed verdict at stage install, and verify never runs", async () => {
    const sha = await e.fixture.commit({ "scripts/bad.sh": "echo no registry >&2\nexit 3\n" });
    const r = await e.run({ sha, commands: { setupInstall: "sh scripts/bad.sh", verify: "scripts/verify" } });
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "install");
    assert.equal(r.exitCode, 3);
    assert.equal(r.evidence.state, "not_collected");
    assert.match(r.logTail, /no registry/);
  });

  test("an install that hangs is stopped at its timeout and counts as timed out", async () => {
    const r = await e.run({ commands: { setupInstall: "sleep 600", verify: "scripts/verify" }, installTimeoutMs: 2000 });
    assert.equal(r.outcome, "timed_out");
    assert.equal(r.passed, false);
    assert.equal(r.stage, "install");
    assert.equal(await labelled(r.verifyId), "");
  });
});

describe("timeouts and infrastructure", () => {
  test("a verify that hangs is killed at the timeout and counts as failed; no process or container is left", async () => {
    const t0 = Date.now();
    const r = await e.run({ commands: { setupInstall: "true", verify: "sleep 600" }, verifyTimeoutMs: 3000 });
    assert.equal(r.outcome, "timed_out");
    assert.equal(r.passed, false);
    assert.equal(r.exitCode, null);
    assert.ok(Date.now() - t0 < 60_000);
    assert.equal(await labelled(r.verifyId), "");
    assert.deepEqual(await remaining(r.verifyId), []);
  });

  test("a missing verify command is exit 127 of a container that started: a fail, not an infrastructure error", async () => {
    const r = await e.run({ commands: { setupInstall: "true", verify: "scripts/does-not-exist" } });
    assert.equal(r.outcome, "failed");
    assert.equal(r.exitCode, 127);
  });

  test("a missing image is an infrastructure error, thrown, and the run leaves nothing behind", async () => {
    const id = "infra-missing-image";
    await assert.rejects(e.run({ image: "localhost/kiln-no-such-image:0", verifyId: id }), (err: unknown) => err instanceof VerifyInfraError && err.verifyId === id && !err.cleanupFailed);
    assert.equal(await labelled(id), "");
  });

  test("cleanupVerify removes exactly the resources of one id, by label", async () => {
    const mine = "cleanup-mine";
    const other = "cleanup-other";
    for (const id of [mine, other]) {
      await docker(["volume", "create", "--label", `kiln.test=${e.t.id}`, "--label", `kiln.verify=${id}`, `kiln-t-${e.t.id}-${id}`], { timeoutMs: 120_000 });
      await docker(["create", "--name", `kiln-t-${e.t.id}-${id}`, "--label", `kiln.test=${e.t.id}`, "--label", `kiln.verify=${id}`, e.image, "true"], { timeoutMs: 120_000 });
    }
    await cleanupVerify(mine);
    assert.equal(await labelled(mine), "");
    assert.notEqual(await labelled(other), "");
    await cleanupVerify(other);
    assert.equal(await labelled(other), "");
  });
});
