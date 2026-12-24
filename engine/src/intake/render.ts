import { sanitize } from "../context/fence.ts";
import { stripHtmlComments } from "./text.ts";

/** Rounds after which a text that still changes is refused: deeper nesting than this is not something a person writes. */
export const MAX_RENDER_ROUNDS = 16;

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

/** `](target)` with balanced parentheses in the target, removed to the closing one. An unbalanced one is not a link and stays. Linear. */
function removeInlineTargets(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf("](", from);
    if (at < 0) return out + text.slice(from);
    let depth = 1;
    let i = at + 2;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    if (depth > 0) {
      out += text.slice(from, at + 2);
      from = at + 2;
    } else {
      out += `${text.slice(from, at)}]`;
      from = i;
    }
  }
}

/** One round of "remove what a renderer does not show". Never makes the text longer. */
function round(text: string, comments: "drop" | "keep"): string {
  const noComments = comments === "drop" ? stripHtmlComments(text) : text.replace(COMMENT_DELIMS, "");
  return sanitize(unescapeEntities(removeInlineTargets(noComments.replace(TAG, "").replace(REF_DEF, "").replace(REF_USE, "]"))))
    .replace(MARKS, "");
}

/**
 * The text as a renderer shows it, near enough, found by removing until nothing changes: comments (an unclosed one to the end of
 * the text), tags and autolinks, link and image targets (inline with balanced parentheses, reference uses and definitions),
 * brackets, parentheses, emphasis and code marks, backslashes, character references, and invisible characters. It is only
 * searched, never shown. `settled` is false when the text still changed after MAX_RENDER_ROUNDS: the caller refuses.
 */
export function renderOnce(text: string, comments: "drop" | "keep"): { text: string; settled: boolean } {
  let cur = text;
  for (let i = 0; i < MAX_RENDER_ROUNDS; i++) {
    const next = round(cur, comments);
    if (next === cur) return { text: cur, settled: true };
    cur = next;
  }
  return { text: cur, settled: round(cur, comments) === cur };
}

export type Views = { views: string[]; settled: boolean };

/**
 * Every reading of a ticket text that a guard must search: as written, with character references resolved, and as rendered
 * with a comment's content hidden and with only its delimiters hidden (a reader of the raw text sees that content).
 */
export function textViews(rawText: string): Views {
  const text = sanitize(rawText);
  const dropped = renderOnce(text, "drop");
  const kept = renderOnce(text, "keep");
  return { views: [...new Set([text, unescapeEntities(text), dropped.text, kept.text])], settled: dropped.settled && kept.settled };
}
