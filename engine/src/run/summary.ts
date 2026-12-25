import { cleanFor } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import { limitEnd } from "./limits.ts";
import { VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import type { TaskDeps } from "./types.ts";

export const FINDINGS_EVENT = "eval.findings";
export type FindingsPayload = { decision: "accept" | "reject"; headSha: string; text: CleanText };
const MAX_SUMMARY = 3000;
const MAX_LINES = 8;

/**
 * What a person reads when the task is BLOCKED (spec 6.2: "kèm tóm tắt"): the reason, the counters and the cause of each
 * failed verify and each reject, newest last. All of it is untrusted text (verify output, evaluator findings): one line
 * each, redacted, cut. The engine's own words come first and are never cut (L106).
 */
export function blockSummary(d: TaskDeps, reason: string): CleanText {
  const t = d.store.getTask(d.cfg.task.task_id)!;
  const events = d.store.listEvents(t.id);
  const lines: string[] = [];
  for (const e of events) {
    if (e.type === VERIFIED_EVENT && (e.payload as VerifiedPayload).passed === false) lines.push(`verify failed at ${(e.payload as VerifiedPayload).sha.slice(0, 8)}: ${(e.payload as VerifiedPayload).reason}`);
    if (e.type === FINDINGS_EVENT && (e.payload as FindingsPayload).decision === "reject") lines.push(`evaluator rejected ${(e.payload as FindingsPayload).headSha.slice(0, 8)}: ${(e.payload as FindingsPayload).text}`);
  }
  const free = lines.slice(-MAX_LINES).map((l) => cleanFor(d, l, 400, true));
  const limit = limitEnd(d.store, d.cfg, t.id);
  const head = `${limit === undefined ? "" : `${limit.detail}. `}Blocked (${reason}) after ${t.attempts} attempts, ${t.infra} infrastructure retries and ${t.runs} runs. A person must look.`;
  return cleanFor(d, [head, ...(free.length === 0 ? [] : ["Causes, oldest first (untrusted text):", ...free.map((l) => `- ${l}`)])].join("\n"), MAX_SUMMARY);
}
