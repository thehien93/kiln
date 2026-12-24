import { sanitize } from "../context/fence.ts";
import { stripHtmlComments } from "./text.ts";

/** Rounds after which a text that still changes is refused: deeper nesting than this is not something a person writes. */
export const MAX_RENDER_ROUNDS = 16;

/** A ticket is at most 64 KiB (text.ts); a view of anything longer than this is refused unread. */
export const MAX_VIEW_CHARS = 2 * 65_536;

const ENTITY = /&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|(period));/gi;
const NAMED: Record<string, string> = { period: "." };
const TAG = /<\/?[A-Za-z][^<>]*>/g;
const REF_USE = /\]\[[^\]\n]*\]/g;
const REF_DEF = /^ {0,3}\[[^\]\n]*\]:[^\n]*$/gm;
const MARKS = /[\\*_~`[\]()]/g;
const COMMENT_DELIMS = /<!--|-->/g;

// Only `&period;` needs a name: `&` splits tokens, so a separator spelled as an entity leaves the file name as a token of its own.
export function unescapeEntities(text: string): string {
  return text.replace(ENTITY, (_m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED[name.toLowerCase()] ?? "";
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
    return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

/** Counts the characters a pass visits, so a test can bound the work without a clock. */
export type Meter = { steps: number };

/**
 * `](target)` with balanced parentheses in the target, removed to the closing one. An unbalanced one is not a link and stays.
 * Linear: one pass pairs every `(` with its `)` with a stack, then one pass over the openings never looks back.
 */
function removeInlineTargets(text: string, meter?: Meter): string {
  const match = new Int32Array(text.length).fill(-1);
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 40) open.push(i);
    else if (c === 41 && open.length > 0) match[open.pop() as number] = i;
  }
  if (meter) meter.steps += text.length;
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf("](", from);
    if (at < 0) break;
    const close = match[at + 1] ?? -1;
    if (meter) meter.steps += at + 2 - from;
    if (close < 0) {
      parts.push(text.slice(from, at + 2));
      from = at + 2;
    } else {
      parts.push(text.slice(from, at), "]");
      from = close + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.join("");
}

/** `<!...>` and `<?...?>` (CDATA, doctype, processing instructions): a renderer shows none of them. Linear: each opening is consumed to its `>`, and with no `>` left the rest stays. */
function removeDeclarations(text: string, meter?: Meter): string {
  const lastGt = text.lastIndexOf(">");
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf("<", from);
    if (at < 0 || at > lastGt) break;
    const next = text.charCodeAt(at + 1);
    if (next !== 33 && next !== 63) {
      parts.push(text.slice(from, at + 1));
      from = at + 1;
      continue;
    }
    const close = text.indexOf(">", at + 2);
    parts.push(text.slice(from, at));
    from = close + 1;
  }
  if (meter) meter.steps += text.length;
  parts.push(text.slice(from));
  return parts.join("");
}

/** One round of "remove what a renderer does not show". Never makes the text longer. */
function round(text: string, comments: "drop" | "keep", meter?: Meter): string {
  const noComments = comments === "drop" ? stripHtmlComments(text) : text.replace(COMMENT_DELIMS, "");
  const noTags = removeDeclarations(noComments, meter).replace(TAG, "").replace(REF_DEF, "").replace(REF_USE, "]");
  return sanitize(unescapeEntities(removeInlineTargets(noTags, meter))).replace(MARKS, "");
}

/**
 * The text as a renderer shows it, near enough, found by removing until nothing changes: comments (an unclosed one to the end of
 * the text), tags and autolinks, link and image targets (inline with balanced parentheses, reference uses and definitions),
 * brackets, parentheses, emphasis and code marks, backslashes, character references, and invisible characters. It is only
 * searched, never shown. `settled` is false when the text still changed after MAX_RENDER_ROUNDS: the caller refuses.
 */
export function renderOnce(text: string, comments: "drop" | "keep", meter?: Meter): { text: string; settled: boolean } {
  let cur = text;
  for (let i = 0; i < MAX_RENDER_ROUNDS; i++) {
    const next = round(cur, comments, meter);
    if (next === cur) return { text: cur, settled: true };
    cur = next;
  }
  return { text: cur, settled: round(cur, comments, meter) === cur };
}

export type Views = { views: string[]; settled: boolean };

/**
 * Every reading of a ticket text that a guard must search: as written, with character references resolved, and as rendered
 * with a comment's content hidden and with only its delimiters hidden (a reader of the raw text sees that content).
 */
export function textViews(rawText: string, meter?: Meter): Views {
  // Over the stated size no view is built: the gate refuses such a ticket before it gets here, and a direct caller gets "cannot resolve".
  if (rawText.length > MAX_VIEW_CHARS) return { views: [rawText.slice(0, MAX_VIEW_CHARS)], settled: false };
  const text = sanitize(rawText);
  const dropped = renderOnce(text, "drop", meter);
  const kept = renderOnce(text, "keep", meter);
  return { views: [...new Set([text, unescapeEntities(text), dropped.text, kept.text])], settled: dropped.settled && kept.settled };
}
