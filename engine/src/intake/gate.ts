import { findInstructionPaths } from "./paths.ts";
import { textViews } from "./render.ts";
import type { Views } from "./render.ts";
import { MAX_AC_ITEMS, MAX_AC_ITEM_CHARS, MAX_TICKET_BYTES, bytes, normalize } from "./text.ts";
import { taskTypeOf } from "./parse.ts";
import type { ParsedTicket } from "./parse.ts";
import type { Reason, RiskPolicy } from "./types.ts";
import type { TrackerTicket } from "../tracker/types.ts";

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole words, any case, in letters and digits of every script: "auth" is not found in "author". */
function keywordRegex(words: readonly string[]): RegExp | undefined {
  if (words.length === 0) return undefined;
  const alt = words.map((w) => escapeRe(w.normalize("NFKC").toLowerCase())).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, "u");
}

/** The label or the word that marks the ticket as high risk, or undefined. Reads the raw text, hidden comments included. */
export function findHighRisk(ticket: TrackerTicket, policy: RiskPolicy, computed?: Views): string | undefined {
  const have = new Set(ticket.labels.map((l) => l.toLowerCase()));
  if (have.has(policy.allowLabel.toLowerCase())) return undefined;
  for (const l of policy.labels) if (have.has(l.toLowerCase())) return `label ${l}`;
  const re = keywordRegex(policy.keywords);
  // Raw text and the text as a renderer shows it: `pay**ment**` is still a payment.
  const { views, settled } = computed ?? textViews(`${ticket.title}\n${ticket.body}`);
  if (!settled) return "text that cannot be resolved";
  for (const view of views) {
    const hit = re?.exec(normalize(view).normalize("NFKC").toLowerCase());
    if (hit !== null && hit !== undefined) return `word ${hit[0]}`;
  }
  return undefined;
}

/**
 * The deterministic part of the readiness gate (spec 3). It never calls a model, and a ticket that fails here is not
 * shown to one. Returns every reason, in a fixed order, so one comment can list them all.
 */
export function runGate(ticket: TrackerTicket, parsed: ParsedTicket, policy: RiskPolicy): Reason[] {
  const reasons: Reason[] = [];
  // Over the stated size nothing else is read: no view is built, and the one reason is enough for the comment.
  if (bytes(ticket.title) + bytes(ticket.body) > MAX_TICKET_BYTES) return [{ code: "ticket-too-large" }];
  if (parsed.title === "") reasons.push({ code: "missing-title" });
  const ac = parsed.acceptanceCriteria;
  if (ac.length === 0) reasons.push({ code: "missing-ac" });
  else if (ac.length > MAX_AC_ITEMS || ac.some((i) => Array.from(i).length > MAX_AC_ITEM_CHARS)) reasons.push({ code: "ac-too-large" });
  const views = textViews(`${ticket.title}\n${ticket.body}`);
  const paths = findInstructionPaths("", 5, views);
  if (paths.length > 0) reasons.push({ code: "instruction-path", detail: paths.join(", ") });
  const risk = findHighRisk(ticket, policy, views);
  if (risk !== undefined) reasons.push({ code: "high-risk", detail: risk });
  const selfRef = parsed.dependsOn.includes(ticket.ref) ? [`#${ticket.ref}`] : [];
  const badDeps = [...parsed.invalidDependsOn, ...selfRef];
  if (badDeps.length > 0) reasons.push({ code: "invalid-depends-on", detail: badDeps.slice(0, 5).join(", ") });
  if (taskTypeOf(parsed) === undefined) reasons.push({ code: "invalid-type" });
  return reasons;
}
