import assert from "node:assert/strict";
import { test } from "node:test";
import { makeProof } from "./dossier-proof.ts";
import type { Proof } from "./dossier-proof.ts";

test("a proof is good for the run it was made for and no other: a kept proof is refused at the next run", () => {
  const kept = makeProof(7);
  kept.assertFor(7);
  assert.throws(() => kept.assertFor(8), /for run 7, not run 8/);
});

test("an object that has the type only by a cast fails where the narrow function checks it", () => {
  const forged = {} as Proof; // what the ratchet bars in non-test files; the runtime check is the second line of defence
  assert.throws(() => forged.assertFor(1), TypeError);
});
