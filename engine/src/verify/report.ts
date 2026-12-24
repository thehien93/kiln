import type { VerifyResult } from "../contract/index.ts";
import type { MainResult } from "./docker-run.ts";
import type { Evidence } from "./evidence.ts";
import { ExportRejectedError, VerifyError, VerifyInfraError, VerifyInputError, classifyVerifyError } from "./errors.ts";

export type VerifyOutcome = "passed" | "failed" | "timed_out";
/** `integrity`: the guardrail files, the manifests or the tree differ from what was exported (spec 7.4 steps 3 and 6). */
export type VerifyStage = "export" | "prepare" | "install" | "rebuild" | "integrity" | "verify";

export interface IntegrityFinding {
  /** `install`: after the install and before writable_paths are emptied. `verify`: after `verify` exited. */
  phase: "install" | "verify";
  /** At most 20 lines, for people. Untrusted text (names come from the head). */
  problems: string[];
  total: number;
}

export interface VerifyReport {
  /** `timed_out` counts as a failure for every decision: use `passed`. */
  outcome: VerifyOutcome;
  passed: boolean;
  sha: string;
  verifyId: string;
  stage: VerifyStage;
  /** Exit code of the top-level process of the stage; null when it timed out or never ran. */
  exitCode: number | null;
  oomKilled: boolean;
  /** One line for people and logs. */
  reason: string;
  /**
   * What verify.json held. It can never turn a failure into a pass. `unusable` means missing, a symlink,
   * FIFO, directory, too large or invalid; with exit 0 that vetoes the pass (see `vetoed`).
   */
  evidence: Evidence | { state: "not_collected" };
  /** True when `verify` exited 0 but the outcome is `failed` because the evidence is missing, unusable or says failed. */
  vetoed: boolean;
  /** Whether valid evidence matches the exit code; undefined when there is none. */
  evidenceAgrees?: boolean;
  /** Visible notes: what the engine did on its own authority that a reader must know (a guardrail symlink out of the repository was graded as absent), at most MAX_NOTES lines and then "and N more". */
  notes?: string[];
  /** Set when the integrity check failed the run: what differed. */
  integrity?: IntegrityFinding;
  /** For the brief (spec 5.3 item 5), set for a failure: the evidence when valid and failing, else an engine-written failing result. */
  briefResult: VerifyResult | null;
  /** Last output of the stage container. Untrusted text. */
  logTail: string;
  durationMs: number;
  /** True when resources of this run could not be removed: call cleanupVerify(verifyId) or destroySlot. */
  cleanupFailed: boolean;
}

/** Notes shown ahead of the reason, and the longest that section can be: `run/steps.ts` keeps the first 300 characters of `reason`, so what the engine did stands first and the free text is what gets cut. */
export const NOTES_SHOWN = 2;
export const NOTE_SECTION_MAX = 260;

/** The first notes and how many more there are: the part of `reason` that is never cut. `total` is the count of everything noted, not only of the lines kept. */
export function noteSection(notes: readonly string[], total: number): string {
  if (total === 0) return "";
  const shown = notes.slice(0, NOTES_SHOWN);
  return shown.join("; ") + (total > shown.length ? ` and ${total - shown.length} more` : "");
}

/** The reason as it is recorded: the notes first, then the free text. */
export const reasonWithNotes = (reason: string, section: string): string => (section === "" ? reason : `${section} | ${reason}`);

/** The result for the brief with the notes in front of the summary of its first tier (the free text is cut, never the notes). */
export function resultWithNotes(result: VerifyResult, section: string): VerifyResult {
  if (section === "") return result;
  const [first, ...rest] = result.tiers;
  if (first === undefined) return result;
  return { ...result, tiers: [{ ...first, summary: `${section} | ${first.summary ?? ""}`.slice(0, 3900) }, ...rest] };
}

function syntheticFail(reason: string, evidence: VerifyReport["evidence"]): VerifyResult {
  const note = evidence.state === "unusable" ? ` No usable verify.json: ${evidence.reason}.` : "";
  return { passed: false, tiers: [{ tier: "V1", status: "fail", summary: `${reason}.${note}`.slice(0, 3900) }] };
}

export function brief(passed: boolean, reason: string, evidence: VerifyReport["evidence"], section = ""): VerifyResult | null {
  if (passed) return null;
  if (evidence.state === "valid" && !evidence.result.passed) return resultWithNotes(evidence.result, section);
  return syntheticFail(reason, evidence);
}

export function describe(stage: VerifyStage, r: MainResult): { outcome: VerifyOutcome; reason: string } {
  if (r.timedOut) return { outcome: "timed_out", reason: `${stage} timed out and was killed` };
  if (r.exitCode === 0) return { outcome: "passed", reason: `${stage} exited 0` };
  const oom = r.oomKilled ? " (out of memory)" : "";
  return { outcome: "failed", reason: `${stage} exited ${r.exitCode}${oom}${stage === "install" ? pnpmfileHint(r.logTail) : ""}` };
}

/**
 * Advice only, never a decision (L11): the verdict is the exit code. The engine installs with the pnpmfile off (spec 7.4 step 1), and a
 * project that merely HAS a `.pnpmfile.cjs` has `pnpmfileChecksum` in its lockfile, so its frozen install can never match (pnpm 10.30:
 * ERR_PNPM_LOCKFILE_CONFIG_MISMATCH, checked on the real pnpm in pnpmfile.test.ts). Kiln does not support such a project.
 */
const PNPMFILE_MISMATCH = /ERR_PNPM_LOCKFILE_CONFIG_MISMATCH|pnpmfileChecksum/;
const pnpmfileHint = (tail: string): string =>
  PNPMFILE_MISMATCH.test(tail)
    ? "; the lockfile was made with a pnpmfile but the engine installs without one (ignore-pnpmfile): " +
      "Kiln does not run a project's .pnpmfile.cjs, so a project that has one cannot be graded. Remove the pnpmfile and regenerate the lockfile (pnpm install)"
    : "";

export type Verdict = { outcome: VerifyOutcome; reason: string };

/**
 * Exit 0 passes only with valid evidence that also says passed. The kit's scripts/verify exits 0 only after
 * it wrote and read back a passing verify.json (its header: "a missing verify.json is a failure to the
 * engine"), so an honest run always has both; exit 0 without them means a replaced script or tampering.
 * Evidence can only turn a pass into a fail, never the other way: a non-zero exit stays a fail whatever the file says.
 */
export function vetoExitZero(v: Verdict, evidence: Evidence): Verdict & { vetoed: boolean } {
  if (v.outcome !== "passed" || (evidence.state === "valid" && evidence.result.passed)) return { ...v, vetoed: false };
  const why = evidence.state === "unusable" ? evidence.reason : "verify.json says passed is false";
  return { outcome: "failed", reason: `verify exited 0 but ${why}`, vetoed: true };
}

/**
 * What a failure of a step means (L11, L38), by class and never by message: `policy` is a verdict on the head,
 * `config` is the caller's mistake, `infra` is the machine and says nothing about the head. Only these three
 * kinds leave a step; a bare Error from below is `infra` (a defect of ours or of docker, never a failed grade).
 */
export function toVerifyError(name: string, id: string, e: unknown): VerifyError {
  if (e instanceof VerifyError) return e;
  const text = e instanceof Error ? e.message : String(e);
  switch (classifyVerifyError(e)) {
    case "config": return new VerifyInputError(text.slice(0, 500));
    case "policy": return new ExportRejectedError(text.slice(0, 500));
    default: return new VerifyInfraError(name, id, e);
  }
}
