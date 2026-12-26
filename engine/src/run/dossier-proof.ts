/**
 * The proof that an agent start stands inside `aroundAgentRun` (run/dossier-guard.ts, the check of the dossier around every run).
 * `Proof` has a private field, so no object that is not made by `makeProof` has its type; `GuardedAgent.run`, `EvaluatorPort.evaluate`
 * and `EvaluatorPort.reviewContract` take it as a REQUIRED argument, so a call without the guard does not compile. A ratchet
 * (test/ratchet/agent-guard.test.ts) keeps `makeProof` out of every file but the guard (and test files) and refuses a cast to `Proof`.
 */
class Guarded {
  readonly #guarded = true;
  isGuarded(): boolean {
    return this.#guarded;
  }
}

export type Proof = Guarded;

export function makeProof(): Proof {
  return new Guarded();
}
