import { backoffMs } from "../run/classify.ts";
import { classifyError } from "../run/state.ts";
import { boundLog } from "./bound.ts";

/** One command as an argument array, never a shell string. */
export type SetupCommand = readonly string[];
export interface SetupRunRequest {
  /** The commit to run at. The runner starts a clean container with a cold cache for every call. */
  sha: string;
  /** Exactly the sequence that failed. */
  commands: readonly SetupCommand[];
}
export interface SetupRunResult {
  passed: boolean;
  /** Tail of the output. Untrusted. */
  logTail: string;
}
export type SetupRunner = (req: SetupRunRequest) => Promise<SetupRunResult>;

export interface ClassifySetupInput {
  baseSha: string;
  headSha: string;
  /** The command sequence that failed (PREPARING: setup; app of the evaluator: setup, setup-generate, start, healthcheck). */
  commands: readonly SetupCommand[];
  /** `setup_infra_retries` of the project limits: its own budget, never the common `infra` counter. */
  setupInfraRetries: number;
  runSetup: SetupRunner;
  sleep: (ms: number) => Promise<void>;
  /** Required (L118): masks secrets of the text before it is shown. */
  redact: (text: string) => string;
}

/**
 * The decision, as data (spec 4.2 and 4.4). The caller applies it; this module writes no state.
 * - agent: spawn this run with `findings` (attempts + 1, once).
 * - infra: the failure was transient; charge infra + 1 on the common counter once. `rerunHead`: the head has not passed yet, run it normally.
 * - env: run `oops` once, then BLOCKED. `detail` is the last base log.
 */
export type SetupClassification =
  | { class: "agent"; findings: string; baseRuns: number; headRuns: number }
  | { class: "infra"; rerunHead: boolean; setupRetries: number; baseRuns: number; headRuns: number }
  | { class: "env"; detail: string; setupRetries: number; baseRuns: number; headRuns: number };

async function baseAttempt(i: ClassifySetupInput): Promise<SetupRunResult> {
  try {
    return await i.runSetup({ sha: i.baseSha, commands: i.commands });
  } catch (e) {
    // An infrastructure fault is a failed try. A bug, a policy or a config error is not ours to swallow.
    if (classifyError(e).kind !== "infra") throw e;
    return { passed: false, logTail: "" };
  }
}

function checkInput(i: ClassifySetupInput): void {
  if (!Number.isInteger(i.setupInfraRetries) || i.setupInfraRetries < 0) throw new RangeError("setupInfraRetries must be an integer >= 0");
  if (i.commands.length === 0) throw new RangeError("commands must not be empty");
}

/**
 * Spec 4.4 "Setup fail". Never reads an error message: only whether the same commands pass or fail at the base SHA.
 * (1) rerun at base. (2) base fails: retry with backoff inside `setupInfraRetries`; passes again -> infra, budget spent -> env.
 * (3) base passes at once: rerun the head once; fail -> agent, pass -> transient infra. head == base: only (1) and (2).
 * An error thrown by the runner on the head is rethrown: the caller treats it as infrastructure on the common counter.
 */
export async function classifySetupFailure(i: ClassifySetupInput): Promise<SetupClassification> {
  checkInput(i);
  let baseRuns = 0;
  let retries = 0;
  let last = await baseAttempt(i);
  baseRuns++;
  while (!last.passed) {
    if (retries >= i.setupInfraRetries) {
      return { class: "env", detail: boundLog(last.logTail, i.redact), setupRetries: retries, baseRuns, headRuns: 0 };
    }
    retries++;
    await i.sleep(backoffMs(retries));
    last = await baseAttempt(i);
    baseRuns++;
  }
  if (retries > 0) return { class: "infra", rerunHead: true, setupRetries: retries, baseRuns, headRuns: 0 };
  if (i.headSha === i.baseSha) return { class: "infra", rerunHead: true, setupRetries: 0, baseRuns, headRuns: 0 };
  const head = await i.runSetup({ sha: i.headSha, commands: i.commands });
  if (head.passed) return { class: "infra", rerunHead: false, setupRetries: 0, baseRuns, headRuns: 1 };
  return { class: "agent", findings: boundLog(head.logTail, i.redact), baseRuns, headRuns: 1 };
}
