/**
 * The proof that an agent start stands inside `aroundAgentRun` (run/dossier-guard.ts, the check of the dossier around every run).
 * `Proof` has a private field, so no object that is not made by `makeProof` has its type; `GuardedAgent.run`, `EvaluatorPort.evaluate`
 * and `EvaluatorPort.reviewContract` take it as a REQUIRED argument, so a call without the guard does not compile. A ratchet
 * (test/ratchet/agent-guard.test.ts) keeps `makeProof` out of every file but the guard (and test files), and `Proof.assertFor` makes a kept or forged proof fail at the narrow function that starts the run and refuses a cast to `Proof`.
 */
class Guarded {
  readonly #runId: number;
  constructor(runId: number) {
    this.#runId = runId;
  }
  /** The narrow function that starts an agent for run `runId` calls this: a proof kept from another run (or task) is refused, and an object that only has the type by a cast has no such method. */
  assertFor(runId: number): void {
    if (this.#runId !== runId) throw new RangeError(`the proof of the dossier check is for run ${this.#runId}, not run ${runId}`);
  }
}

export type Proof = Guarded;

export function makeProof(runId: number): Proof {
  return new Guarded(runId);
}
