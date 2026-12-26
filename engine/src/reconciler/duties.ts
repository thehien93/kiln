import type { InterventionKind } from "../store/index.ts";

/**
 * Every duty `tick.ts` runs, and the kinds of `human.intervention` it can cause (a person's act that it takes in). A duty that
 * takes in an act of a person names its kind here: the ratchet `engine/test/ratchet/interventions.test.ts` reads this table and
 * the awaited calls of `tick.ts` (they must be the same set), and refuses a kind that is "waiting for its producer" while a duty
 * lists it. A new duty is not run until it is named here (the ratchet is red).
 */
export const DUTIES: Readonly<Record<string, readonly InterventionKind[]>> = Object.freeze({
  revertScan: [],
  revertPhase: [],
  prPhase: ["merged_by_person"],
  ticketPhase: ["new_version_after_claim"],
  phaseDuty: [],
  depsPhase: [],
  versionDuty: [],
  closePrDuty: [],
  matchPendingReverts: [],
  slotDuty: [],
  reviewPhase: ["changes_requested"],
});
