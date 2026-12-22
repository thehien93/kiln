import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSlot } from "../../src/workspace/index.ts";
import { PSQL_PROBE_TIMEOUT_MS, psqlProbe, waitForExitZero } from "./wait-ready.ts";

// Issue #122: the old wait ended when `run` returned a non-empty text, and pg_isready prints a text with exit 1 while
// postgres starts. The probe here is that very command: text and exit 1 twice, then exit 0.
function startingDatabase(rejections: number): { probe: () => Promise<number>; calls: () => number; text: string } {
  let calls = 0;
  return { probe: async () => (++calls <= rejections ? 1 : 0), calls: () => calls, text: "127.0.0.1:5432 - rejecting connections" };
}

test("the old condition (non-empty output) ends at once on a starting database; waiting for exit 0 does not", async () => {
  const old = startingDatabase(2);
  const oldLoopEndsAfter = ((): number => { for (let i = 1; i <= 60; i++) if (old.text !== "") return i; return 60; })();
  assert.equal(oldLoopEndsAfter, 1, "the reproduction: the old loop stops at the first answer, which is still a rejection");
  const fresh = startingDatabase(2);
  assert.equal(await waitForExitZero("db", fresh.probe, { delayMs: 1 }), 3);
  assert.equal(fresh.calls(), 3);
});

test("the wait is bounded: a database that never answers with 0 fails with the reason, after exactly the given tries", async () => {
  const never = startingDatabase(1_000);
  await assert.rejects(waitForExitZero("db", never.probe, { tries: 5, delayMs: 1 }), /db did not answer with exit 0 in 5 tries of 1 ms/);
  assert.equal(never.calls(), 5);
});

test("a probe that throws counts as not ready, and the first success ends the wait", async () => {
  let n = 0;
  const probe = async (): Promise<number> => { if (++n < 3) throw new Error("docker exec failed"); return 0; };
  assert.equal(await waitForExitZero("db", probe, { delayMs: 1 }), 3);
  assert.equal(await waitForExitZero("db", async () => 0, { tries: 1 }), 1, "ready at the first try");
});

test("every exit code but 0 is not ready (pg_isready: 1 rejecting, 2 no answer, 3 no attempt), and the default is 60 tries", async () => {
  const codes = [1, 2, 3, 127, 255, 0];
  let n = 0;
  assert.equal(await waitForExitZero("db", async () => codes[n++]!, { delayMs: 1 }), 6);
  const late = startingDatabase(59); // answers 0 at the 60th try: inside the default bound
  assert.equal(await waitForExitZero("db", late.probe, { delayMs: 1 }), 60);
  const never = startingDatabase(1_000);
  await assert.rejects(waitForExitZero("db", never.probe, { delayMs: 0 }), /in 60 tries/);
  assert.equal(never.calls(), 60, "the default bound is exactly 60 tries");
});

test("the default delay is 500 ms between tries", async () => {
  const t0 = Date.now();
  await assert.rejects(waitForExitZero("db", async () => 1, { tries: 2 }), /in 2 tries of 500 ms/);
  assert.ok(Date.now() - t0 >= 450, `${Date.now() - t0} ms: one delay of 500 ms between the two tries`);
});

// M1 of the review: a slow probe must not kill or start the DB container (execInContainer does both on a timeout).
test("a slow probe counts as not ready and never kills or starts the container", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-probe-"));
  try {
    const bin = join(dir, "docker");
    await writeFile(bin, `#!/bin/sh\necho "$@" >> ${dir}/calls\ncase "$1" in exec) sleep 30;; esac\nexit 0\n`);
    await chmod(bin, 0o755);
    const slot = openSlot("p", "s", { bin });
    const probe = psqlProbe(slot.db, 1_500);
    assert.equal(await probe(), 1, "a probe that outlives its timeout is not ready");
    const calls = (await readFile(join(dir, "calls"), "utf8")).split("\n").filter(Boolean);
    assert.equal(calls.length, 1, `exactly one docker call: ${calls.join(" | ")}`);
    assert.match(calls[0]!, /^exec kiln\.p\.s\.db psql /);
    assert.ok(!calls.some((c) => /^(kill|start|restart|stop)\b/.test(c)), "nothing killed or started");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the default probe timeout is 10 s: a docker that never answers makes the probe return 1 at about that time", async () => {
  assert.equal(PSQL_PROBE_TIMEOUT_MS, 10_000);
  const dir = await mkdtemp(join(tmpdir(), "kiln-probe-"));
  try {
    const bin = join(dir, "docker");
    await writeFile(bin, "#!/bin/sh\nexec sleep 60\n");
    await chmod(bin, 0o755);
    const t0 = Date.now();
    assert.equal(await psqlProbe(openSlot("p", "s", { bin }).db)(), 1);
    const took = Date.now() - t0;
    assert.ok(took >= 9_000 && took < 20_000, `returned after ${took} ms`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
