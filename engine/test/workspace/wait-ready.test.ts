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
// The fake docker logs every call as its first action. How fast the fake starts does not decide anything below: the probe
// returns 1 whenever the timeout passes, and the assertion that matters (no kill, start, restart or stop was ever issued) holds
// or fails whether or not the exec line was logged before the timeout. That the probe does call exec is proved by the next test.
async function fakeDocker(dir: string, execBody: string, startDelaySeconds = 0): Promise<string> {
  const bin = join(dir, "docker");
  // Why `exec` and the redirect: runDocker kills the fake shell on the timeout, and a `sleep` that stays a child of it keeps
  // the stdout pipe open, so runDocker only resolved when the sleep ended (30 s for the first test below, measured). Neither
  // the sleep of the delayed start nor the sleep of the exec body may hold the pipe.
  await writeFile(bin, `#!/bin/sh\nsleep ${startDelaySeconds} >/dev/null 2>&1\necho "$@" >> ${dir}/calls\ncase "$1" in exec) ${execBody};; esac\nexit 0\n`);
  await chmod(bin, 0o755);
  return bin;
}
const loggedCalls = async (dir: string): Promise<string[]> => (await readFile(join(dir, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean);

// L129: run with the fake instant and with the fake delayed past the timeout (it is killed before it logs anything).
for (const startDelaySeconds of [0, 1]) {
  test(`a slow probe counts as not ready and never kills or starts the container (fake starts after ${startDelaySeconds} s)`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "kiln-probe-"));
    try {
      const slot = openSlot("p", "s", { bin: await fakeDocker(dir, "exec sleep 30", startDelaySeconds) });
      assert.equal(await psqlProbe(slot.db, 300)(), 1, "a probe that outlives its timeout is not ready");
      const calls = await loggedCalls(dir);
      assert.ok(!calls.some((c) => /^(kill|start|restart|stop|rm|run)\b/.test(c)), `only reads were issued: ${calls.join(" | ")}`);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("the probe is one docker exec of psql SELECT 1 in the DB container and returns its exit code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-probe-"));
  try {
    const slot = openSlot("p", "s", { bin: await fakeDocker(dir, "exit 3") });
    assert.equal(await psqlProbe(slot.db, 10_000)(), 3);
    const calls = await loggedCalls(dir);
    assert.equal(calls.length, 1, calls.join(" | "));
    assert.equal(calls[0], `exec ${slot.db.name} psql -X -At -U postgres -d postgres -c SELECT 1`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the probe timeout that the docker test passes is 10 s", () => {
  assert.equal(PSQL_PROBE_TIMEOUT_MS, 10_000);
});

// The docker test is the only caller and cannot run here. A literal at that call site would not be seen by the test above, so
// the line of the wait is read (that line only, L125) and must pass the constant.
test("the docker test waits with the pinned probe timeout", async () => {
  const src = await readFile(new URL("./slot-db.docker.test.ts", import.meta.url), "utf8");
  const lines = src.split("\n").filter((l) => l.includes('waitForExitZero("the restarted database"'));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("psqlProbe(slot.db, PSQL_PROBE_TIMEOUT_MS)"), lines[0]);
});
