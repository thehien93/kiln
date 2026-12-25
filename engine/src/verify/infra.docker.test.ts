import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { docker } from "../workspace/docker-cli.ts";
import { openSlot } from "../workspace/index.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { cleanupVerify } from "./docker-run.ts";
import { VerifyInfraError, VerifyInputError } from "./errors.ts";
import type { VerifyReport } from "./run.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const labelled = async (id: string): Promise<string> => (await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 })) + (await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 }));
const PASS_ALL = JSON.stringify({ passed: true, tiers: [{ tier: "V1", status: "pass" }] });
const OK_EXIT = `printf '%s' '${PASS_ALL}' > "$KILN_EVIDENCE_DIR/verify.json"\nexit 0\n`;

/** Wait for the container of `role` in run `id` to be running, then `docker kill` it, as an outside actor would. */
async function killWhenRunning(id: string, role: string, signal = "KILL"): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const found = (await docker(["ps", "-q", "--filter", `label=kiln.verify=${id}`, "--filter", `label=kiln.role=verify-${role}`], { timeoutMs: 120_000 })).trim();
    if (found) { await docker(["kill", "--signal", signal, found], { timeoutMs: 120_000 }); return; }
    await sleep(50);
  }
  throw new Error(`no running ${role} container for ${id}`);
}

async function expectInfra(run: Promise<VerifyReport>, id: string, re: RegExp): Promise<void> {
  await assert.rejects(run, (err: unknown) => err instanceof VerifyInfraError && err.verifyId === id && re.test(err.message) && !err.cleanupFailed, `${id}`);
  assert.equal(await labelled(id), "", "the run cleaned up after the fault");
}

describe("faults of the infrastructure are thrown, never graded as a fail", () => {
  test("verify container killed from outside mid-run", async () => {
    const id = "infra-kill-verify";
    const sha = await e.withScript("long", "sleep 60\n");
    const run = e.run({ sha, verifyId: id, commands: { setupInstall: "true", verify: "sh scripts/long.sh" } });
    await killWhenRunning(id, "verify");
    await expectInfra(run, id, /killed from outside/);
  });

  test("verify container sent HUP from outside (exit 129) is infrastructure too", async () => {
    const id = "infra-hup-verify";
    const sha = await e.withScript("longhup", "sleep 60\n");
    const run = e.run({ sha, verifyId: id, commands: { setupInstall: "true", verify: "sh scripts/longhup.sh" } });
    await killWhenRunning(id, "verify", "HUP");
    await expectInfra(run, id, /killed from outside \(exit 129/);
  });

  test("install container killed from outside mid-run", async () => {
    const id = "infra-kill-install";
    const run = e.run({ verifyId: id, commands: { setupInstall: "sleep 60", verify: "scripts/verify" } });
    await killWhenRunning(id, "install");
    await expectInfra(run, id, /killed from outside/);
  });

  test("a process of the code under test that kills itself is the head's fault: a fail with exit 137", async () => {
    const sha = await e.withScript("selfkill", "kill -9 $$\n");
    const r = await e.run({ sha, commands: { setupInstall: "true", verify: "sh scripts/selfkill.sh" } });
    assert.equal(r.outcome, "failed");
    assert.equal(r.exitCode, 137);
  });

  test("the evidence keeper killed mid-run: the evidence is lost, which is infrastructure", async () => {
    const id = "infra-kill-keeper";
    const sha = await e.withScript("slow", `sleep 5\n${OK_EXIT}`);
    const run = e.run({ sha, verifyId: id, commands: { setupInstall: "true", verify: "sh scripts/slow.sh" } });
    await killWhenRunning(id, "keeper");
    await expectInfra(run, id, /evidence keeper/);
  });

  test("a runner that is not there is infrastructure; a runner that is already stopped is normal", async () => {
    const missing = openSlot(e.slot.projectId, "nonexistent");
    await assert.rejects(e.run({ slot: missing, verifyId: "infra-no-runner" }), (err: unknown) => err instanceof VerifyInfraError && err.step === "stop-runner");
    assert.equal(await labelled("infra-no-runner"), "");
    await docker(["stop", e.slot.runner.name], { timeoutMs: 120_000 }).catch(() => {});
    const r = await e.run();
    assert.equal(r.outcome, "passed");
  });
});

describe("what the install leaves behind", () => {
  test("directories with mode 500 or 555 in writable paths do not break the run", async () => {
    const inst = "mkdir -p test-results/a node_modules/pkg\necho x > test-results/a/f\nchmod 500 test-results/a test-results\nchmod 555 node_modules\nexit 0\n";
    const sha = await e.fixture.commit({ "scripts/inst.sh": inst, "scripts/v.sh": OK_EXIT });
    const r = await e.run({ sha, commands: { setupInstall: "sh scripts/inst.sh", verify: "sh scripts/v.sh" } });
    assert.equal(r.outcome, "passed", `${r.reason}\n${r.logTail}`);
  });

  // W2-02: the integrity check (spec 7.4 step 3) now runs before writable_paths are emptied (step 4), and it cannot list a
  // path longer than PATH_MAX, so this tree is stopped there, still as a fail of the head. The verdict (failed, head's fault,
  // verify never ran) is unchanged; only the stage that catches it moved from `install` to `integrity`.
  test("a tree that cannot be listed or emptied is a fail of the head, not infrastructure", async () => {
    const inst = "mkdir -p test-results && cd test-results\ni=0\nwhile [ $i -lt 40 ]; do n=$(printf 'd%.0s' $(seq 1 200)); mkdir $n && cd $n; i=$((i+1)); done\nexit 0\n";
    const sha = await e.fixture.commit({ "scripts/inst.sh": inst });
    const r = await e.run({ sha, commands: { setupInstall: "sh scripts/inst.sh", verify: "scripts/verify" } });
    assert.equal(r.outcome, "failed", `${r.reason}`);
    assert.equal(r.stage, "integrity");
    assert.match(r.integrity?.problems.join("\n") ?? "", /unreadable:ENAMETOOLONG/);
    assert.equal(r.evidence.state, "not_collected");
  });
});

describe("hostile names and ids", () => {
  test("a path component over 255 bytes is a fail at stage export", async () => {
    const sha = await e.fixture.commit({ [`src/${"n".repeat(300)}.txt`]: "x\n" });
    const r = await e.run({ sha });
    assert.equal(r.outcome, "failed");
    assert.equal(r.stage, "export");
    assert.match(r.reason, /longer than 255/);
  });

  test("two runs started together with one verifyId: exactly one runs, the other is refused and the first is not disturbed", async () => {
    const id = "race-id-0001";
    const sha = await e.withScript("racer", `sleep 3\n${OK_EXIT}`);
    const o = { sha, verifyId: id, commands: { setupInstall: "true", verify: "sh scripts/racer.sh" } };
    const results = await Promise.allSettled([e.run(o), e.run(o)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(refused.length, 1);
    assert.ok((refused[0] as PromiseRejectedResult).reason instanceof VerifyInputError);
    assert.equal((ok[0] as PromiseFulfilledResult<VerifyReport>).value.outcome, "passed");
    assert.equal(await labelled(id), "");
  });

  test("a verifyId that already has resources is refused before anything is shared, and its resources are untouched", async () => {
    const id = "reuse-id-0001";
    await docker(["volume", "create", "--label", `kiln.test=${e.t.id}`, "--label", `kiln.verify=${id}`, `kiln-t-${e.t.id}-reuse`], { timeoutMs: 120_000 });
    try {
      await assert.rejects(e.run({ verifyId: id }), (err: unknown) => err instanceof VerifyInputError && /already has resources/.test(err.message));
      assert.equal((await docker(["volume", "ls", "-q", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 })).split("\n").length, 1, "only the volume that was there");
      assert.equal(await docker(["ps", "-aq", "--filter", `label=kiln.verify=${id}`], { timeoutMs: 120_000 }), "");
    } finally { await cleanupVerify(id); }
  });
});
