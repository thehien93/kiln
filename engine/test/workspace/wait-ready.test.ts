import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForExitZero } from "./wait-ready.ts";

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
