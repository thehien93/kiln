import { textFingerprint } from "./hash.ts";
import { DEFAULT_RISK_POLICY } from "./types.ts";
import type { IntakeInput } from "./intake.ts";
import type { ReadinessLlm } from "./llm.ts";
import type { TrackerTicket } from "../tracker/types.ts";

export const GOOD_BODY = [
  "The RSVP form loses the guest's emoji.",
  "",
  "## Acceptance criteria",
  "- Given a guest who types an emoji in the name field, When the form is saved, Then the saved name equals the typed name.",
  "- Given an existing guest, When the name is read back, Then the emoji is shown.",
].join("\n");

export function ticketOf(over: Partial<TrackerTicket> = {}): TrackerTicket {
  return {
    ref: "42",
    url: "https://github.com/acme/site/issues/42",
    title: "RSVP form loses emoji",
    body: GOOD_BODY,
    labels: ["kiln:ready"],
    open: true,
    stateReason: null,
    closedAt: null,
    updatedAt: "2026-12-01T10:00:00Z",
    ...over,
  };
}

export const READY_ANSWER = JSON.stringify({ verdict: "ready", questions: [] });

/** A model that logs each request, so a test asserts the exact log: zero calls is as visible as one. */
export function fakeLlm(answer: string | Error = READY_ANSWER): { llm: ReadinessLlm; log: { system: string; prompt: string }[] } {
  const log: { system: string; prompt: string }[] = [];
  return {
    log,
    llm: async (req) => {
      log.push(req);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

export function inputOf(over: Partial<IntakeInput> = {}): IntakeInput {
  const ticket = over.ticket ?? ticketOf();
  return {
    ticket,
    verifiedText: textFingerprint(ticket),
    projectId: "site",
    version: 1,
    policy: DEFAULT_RISK_POLICY,
    trust: { trusted: true, basis: "written-by-writer" },
    llm: fakeLlm().llm,
    now: () => new Date("2026-12-05T08:30:01.000Z"),
    secrets: ["ghs_secrettokenvalue1234567890"],
    ...over,
  };
}
