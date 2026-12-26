import { writerCheck } from "../intake/index.ts";
import { cleanText } from "../state/clean.ts";
import type { TrackerAdapter } from "../tracker/index.ts";

// The answer of a person (spec 4.2, "người trả lời bằng comment"): comments on the ticket written after the engine's comment about the
// block, by people with write access. Untrusted text, cleaned and bounded; it reaches the next run fenced as data (run/answers-brief.ts).

export const ANSWERS_EVENT = "task.answers";

export const MAX_ANSWERS = 20;
export const MAX_ANSWER_BYTES = 4000;
export const MAX_ANSWERS_TOTAL_BYTES = 24_000;
/** Distinct accounts whose permission is asked in one resume. The rest are not asked and count as `unchecked`. */
export const MAX_ANSWER_LOGINS = 25;

export type Answer = { id: number; login: string; text: string };

/** What was taken, and what was left out and why: a person who sees fewer answers than they wrote is told. All text in it is the engine's or cleaned. */
export type AnswerBatch = {
  /** The id of the engine's own comment about the block: only comments after it count (an id, never a time: lesson AK). Null: the comment was not found. */
  anchorId: number | null;
  items: Answer[];
  notWriters: number;
  unchecked: number;
  /** Cut by a bound of count or size after the permission check. */
  cut: boolean;
  /** The ticket has more comments than one resume reads. */
  truncated: boolean;
  note?: string;
};

export type CollectInput = {
  tracker: Pick<TrackerAdapter, "listComments" | "canWrite">;
  ref: string;
  /** The marker of the engine's comment about THIS block. */
  marker: string;
  engineLogin: string;
  redact: (text: string) => string;
};

/**
 * Takes the answers. The anchor is the engine's own comment that carries the marker (author = the engine's login, so a stranger cannot plant
 * one); without it nothing is taken. An author counts when it is a person and has write access or more NOW (`writerCheck`, the rule of
 * intake/trust.ts); a permission that cannot be read throws, so the act is refused and nothing is guessed.
 */
export async function collectAnswers(i: CollectInput): Promise<AnswerBatch> {
  const listed = await i.tracker.listComments(i.ref);
  const me = i.engineLogin.toLowerCase();
  const anchor = listed.comments.find((c) => c.login?.toLowerCase() === me && c.body.includes(i.marker));
  const base: AnswerBatch = { anchorId: anchor?.id ?? null, items: [], notWriters: 0, unchecked: 0, cut: false, truncated: listed.truncated };
  if (anchor === undefined) return { ...base, note: "the engine's comment about this block was not found on the ticket, so no comment was read as an answer" };
  const check = writerCheck(i.tracker, MAX_ANSWER_LOGINS);
  let bytes = 0;
  const out: AnswerBatch = { ...base, items: [] };
  for (const c of listed.comments) {
    if (c.id <= anchor.id || c.login?.toLowerCase() === me) continue;
    if (c.login === null) { out.notWriters++; continue; }
    const verdict = await check({ login: c.login, person: c.person });
    if (verdict === "not-writer") { out.notWriters++; continue; }
    if (verdict === "unchecked") { out.unchecked++; continue; }
    const text = cleanText(c.body, i.redact, MAX_ANSWER_BYTES);
    if (text.trim() === "") continue;
    if (out.items.length >= MAX_ANSWERS || bytes + Buffer.byteLength(text) > MAX_ANSWERS_TOTAL_BYTES) { out.cut = true; continue; }
    bytes += Buffer.byteLength(text);
    out.items.push({ id: c.id, login: cleanText(c.login, i.redact, 100), text });
  }
  return out;
}

/** One line for the person who ran the command: what was taken and what was not. */
export function describeAnswers(b: AnswerBatch): string {
  if (b.note !== undefined) return b.note;
  const left = [b.notWriters > 0 ? `${b.notWriters} from accounts without write access` : "", b.unchecked > 0 ? `${b.unchecked} from accounts beyond the ${MAX_ANSWER_LOGINS} whose permission is asked` : "", b.cut ? "some over the bounds of count or size" : "", b.truncated ? "the ticket has more comments than are read" : ""].filter((x) => x !== "");
  return `${b.items.length} comment(s) after the block reach the next run${left.length === 0 ? "" : `; left out: ${left.join("; ")}`}`;
}

type Ev = { seq: number; type: string; payload?: unknown };

/**
 * The answers a run still has to read: the newest `task.answers` that has items, until the task is blocked again or its head is accepted
 * (they are not tied to one run: a resume that goes to verify spawns no implementer, and the fix after it needs them).
 */
export function activeAnswers(events: readonly Ev[]): AnswerBatch | undefined {
  let found: { seq: number; batch: AnswerBatch } | undefined;
  let closedAt = 0;
  for (const e of events) {
    if (e.type === ANSWERS_EVENT) {
      const b = e.payload as Partial<AnswerBatch> | null;
      if (b !== null && Array.isArray(b?.items) && b.items.length > 0) found = { seq: e.seq, batch: b as AnswerBatch };
    } else if (e.type === "task.transition") {
      const p = e.payload as { to?: unknown; event?: unknown } | null;
      if (p?.to === "BLOCKED" || p?.event === "accept") closedAt = e.seq;
    }
  }
  return found !== undefined && found.seq > closedAt ? found.batch : undefined;
}
