import assert from "node:assert/strict";
import { test } from "node:test";
import { afterEach } from "node:test";
import { runTask } from "./loop.ts";
import { classifyError } from "./state.ts";
import { makeEnv, handoffOf, resultOf } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";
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

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });

test("a proof for the wrong run is a bug of the engine: classifyError says so, and runTask propagates it instead of retrying it as infrastructure", async () => {
  const wrong = (() => { try { makeProof(7).assertFor(8); } catch (e) { return e; } })();
  assert.equal(classifyError(wrong).kind, "bug");
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const real = e.deps.makeAgent;
  e.deps.makeAgent = (exec) => ({ ...real(exec), run: (_input, proof) => { proof.assertFor(-1); return Promise.resolve(resultOf({ handoff: handoffOf(_input) })); } });
  await assert.rejects(runTask(e.deps), (err: unknown) => err instanceof RangeError && /the proof of the dossier check/.test(err.message));
  assert.equal(e.store.getTask(e.deps.cfg.task.task_id)?.infra, 0, "not counted as an infrastructure fault");
});
