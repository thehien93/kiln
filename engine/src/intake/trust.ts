import { createHash } from "node:crypto";
import type { TicketProvenance } from "../tracker/types.ts";

/**
 * Who may trigger work (the owner's rule for a public repository, closed by default). Ticket text is trusted only if its
 * CURRENT version was written or approved by a person with write access or more (spec 4.6's notion of a person who counts):
 *  (a) the last change of the title or the body was made by such a person, or
 *  (b) such a person set the ready label AFTER that last change, and the label has not been removed since.
 * The actor counts, not the presence of the label. A bot, an app, a template, a deleted account and any missing datum are not trusted.
 * Addition to the spec (spec 3 says nothing about who may edit): named in the PR for the owner.
 */
export type TrustVerdict =
  | { trusted: true; basis: "written-by-writer" | "labelled-by-writer" }
  | { trusted: false; reason: "history-unreadable" | "not-written-by-writer" | "not-approved-by-writer" };

export interface TrustSource {
  provenance(ref: string): Promise<TicketProvenance>;
  canWrite(login: string): Promise<boolean>;
}

const time = (at: string): number => Date.parse(at);

/**
 * A failure of the source (network, API, truncated history) THROWS: the caller must treat the ticket as not trusted, must not
 * run intake, and retries later without a comment, because the cause is not the ticket. Permission is read NOW, so a
 * permission lost since the edit or the label means "not trusted".
 */
export async function assessTrust(src: TrustSource, ref: string): Promise<TrustVerdict> {
  const prov = await src.provenance(ref);
  const cache = new Map<string, Promise<boolean>>();
  const isWriter = async (by: { login: string; person: boolean } | null): Promise<boolean> => {
    if (by === null || !by.person) return false;
    const key = by.login.toLowerCase();
    if (!cache.has(key)) cache.set(key, src.canWrite(by.login));
    return (await cache.get(key)) === true;
  };
  const times = prov.changes.map((c) => time(c.at));
  if (prov.changes.length === 0 || times.some(Number.isNaN)) return { trusted: false, reason: "history-unreadable" };
  const last = Math.max(...times);
  // Changes made in the same second as the last one all count: every one of them must be by a writer.
  const lastChanges = prov.changes.filter((_, i) => times[i] === last);
  if ((await Promise.all(lastChanges.map((c) => isWriter(c.by)))).every(Boolean)) return { trusted: true, basis: "written-by-writer" };
  const approved = prov.approvals.length > 0 && prov.approvals.every((a) => a !== null && time(a.at) > last);
  if (approved && (await Promise.all(prov.approvals.map((a) => isWriter(a?.by ?? null)))).every(Boolean)) {
    return { trusted: true, basis: "labelled-by-writer" };
  }
  return { trusted: false, reason: prov.approvals.some((a) => a !== null) ? "not-approved-by-writer" : "not-written-by-writer" };
}

/** One comment for a change by someone without write access after the claim: the run goes on with the approved text. */
export function untrustedEditComment(contentHash: string): { marker: string; text: string } {
  const marker = `<!-- kiln:trust-edit ${createHash("sha256").update(contentHash).digest("hex").slice(0, 16)} -->`;
  const text = [
    marker,
    "This ticket was changed by an account without write access after Kiln started the work.",
    "Kiln keeps working from the text it approved before, and does not read the change.",
    "A maintainer should review the change. To make Kiln start again from the new text, edit the ticket as a maintainer.",
  ].join("\n");
  return { marker, text };
}
