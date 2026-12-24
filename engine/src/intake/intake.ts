import { buildTask, taskIdOf } from "./contract.ts";
import { clarificationComment } from "./comment.ts";
import { IntakeError } from "./errors.ts";
import { runGate } from "./gate.ts";
import { contentHash, gateFingerprint, textFingerprint } from "./hash.ts";
import { askReadiness } from "./llm.ts";
import type { ReadinessLlm } from "./llm.ts";
import { parseTicket } from "./parse.ts";
import type { TrustVerdict } from "./trust.ts";
import type { Reason, RiskPolicy, TaskContract } from "./types.ts";
import type { TrackerTicket } from "../tracker/types.ts";

export type IntakeInput = {
  ticket: TrackerTicket;
  projectId: string;
  /** 1 for a new task; N for `@vN` after an edit that cancelled the previous version. */
  version: number;
  policy: RiskPolicy;
  /** Required: `assessTrust` of the ticket as it is now. An untrusted ticket is refused before the gate and never reaches the model. */
  trust: TrustVerdict;
  /** Required: `textFingerprint` of the ticket that `trust` was assessed on (the snapshot's). Any other text is refused: what is used is what was trusted. */
  verifiedText: string;
  llm: ReadinessLlm;
  now: () => Date;
  /** Required (L118): every secret the engine holds, so that a comment never carries one. */
  secrets: readonly string[];
};

type Common = { taskId: string; contentHash: string; gateFingerprint: string };

/**
 * The decision for the state machine (spec 4.2 rows "readiness ok" and "readiness fail"), as data: this module writes no state.
 * `needs-clarification` carries the comment text for the tracker and no task: a ticket without acceptance criteria has no valid contract.
 */
export type IntakeResult =
  | (Common & { readiness: "ready"; event: "readiness-ok"; to: "QUEUED"; task: TaskContract })
  | (Common & { readiness: "needs-clarification"; event: "readiness-fail"; to: "NEEDS_CLARIFICATION"; reasons: Reason[]; comment: string });

const PROJECT_ID = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Spec 3, "Intake readiness gate": the deterministic gate first, then ONE model call, and only if the gate passed.
 * The model can turn ready into needs-clarification and never the other way: a ticket the gate refused is never shown to
 * it, and its "ready" changes nothing. A model failure throws IntakeError READINESS_LLM_FAILED (infra); it is never "ready".
 */
export async function intakeTicket(input: IntakeInput): Promise<IntakeResult> {
  if (!PROJECT_ID.test(input.projectId) || !Number.isInteger(input.version) || input.version < 1) {
    throw new IntakeError("INVALID_INPUT", "the project id or the version is not valid");
  }
  const { ticket, policy } = input;
  if (textFingerprint(ticket) !== input.verifiedText) throw new IntakeError("INVALID_INPUT", "the ticket text is not the text that was verified");
  const parsed = parseTicket(ticket);
  const common: Common = {
    taskId: taskIdOf(input.projectId, ticket.ref, input.version),
    contentHash: contentHash(parsed),
    gateFingerprint: gateFingerprint(ticket, policy, input.trust.trusted),
  };
  const notReady = (reasons: Reason[], questions: string[]): IntakeResult => ({
    ...common,
    readiness: "needs-clarification",
    event: "readiness-fail",
    to: "NEEDS_CLARIFICATION",
    reasons,
    comment: clarificationComment(reasons, questions, input.secrets),
  });
  if (!input.trust.trusted) return notReady([{ code: "untrusted" }], []);
  const reasons = runGate(ticket, parsed, policy);
  if (reasons.length > 0) return notReady(reasons, []);
  const answer = await askReadiness(input.llm, parsed);
  if (!answer.ready) return notReady([{ code: "unclear" }], answer.questions);
  const task = buildTask({ ticket, parsed, projectId: input.projectId, version: input.version, fetchedAt: input.now().toISOString() });
  return { ...common, readiness: "ready", event: "readiness-ok", to: "QUEUED", task };
}
