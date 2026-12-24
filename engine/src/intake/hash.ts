import { createHash } from "node:crypto";
import type { ParsedTicket } from "./parse.ts";
import type { RiskPolicy } from "./types.ts";
import type { TrackerTicket } from "../tracker/types.ts";

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Hash of what a person wrote (spec 3): title, description, acceptance criteria and depends_on, as separate fields in
 * canonical JSON, so moving text from one field to another changes it. NOT in it: labels, state, comments, timestamps,
 * constraints (the spec lists four fields) and the text of hidden `<!-- -->` comments. `depends_on` is a set: its order does not matter.
 */
export function contentHash(p: Pick<ParsedTicket, "title" | "description" | "acceptanceCriteria" | "dependsOn" | "invalidDependsOn">): string {
  const dependsOn = [...new Set([...p.dependsOn.map((n) => `#${n}`), ...p.invalidDependsOn])].sort();
  return sha256({ title: p.title, description: p.description, acceptance_criteria: p.acceptanceCriteria, depends_on: dependsOn });
}

/**
 * What the readiness gate reads besides the text: the high-risk labels and the allow label (lower-cased, sorted), and
 * whether the ticket is trusted (trust.ts). A maintainer who approves a waiting ticket changes the second part only.
 * Labels are not in the content hash, so adding the allow label to a ticket that waits for clarification would
 * never run the gate again. Before the first claim the caller compares this too and re-runs intake in the same
 * version. After a claim it is ignored: a label never cancels a run.
 */
export function gateFingerprint(ticket: Pick<TrackerTicket, "labels">, policy: RiskPolicy, trusted: boolean): string {
  const watched = new Set([...policy.labels, policy.allowLabel].map((l) => l.toLowerCase()));
  const present = [...new Set(ticket.labels.map((l) => l.toLowerCase()).filter((l) => watched.has(l)))].sort();
  return sha256({ gate_labels: present, trusted });
}

/**
 * Everything of a ticket that trust and the gate read: title, body and labels, as separate fields. Two reads of a ticket with
 * the same fingerprint are the same text for every purpose here; the fingerprint of the trusted read is what intake checks (intake.ts).
 */
export function textFingerprint(ticket: Pick<TrackerTicket, "title" | "body" | "labels">): string {
  return sha256({ title: ticket.title, body: ticket.body, labels: [...ticket.labels].sort() });
}
