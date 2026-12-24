import { sanitize } from "../context/fence.ts";

/** Title and body of a ticket together, in UTF-8 bytes (L132). More than this is sent back to the author, not cut. */
export const MAX_TICKET_BYTES = 65_536;
export const MAX_AC_ITEMS = 50;
export const MAX_AC_ITEM_CHARS = 2_000;

export const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/** Same text for the hash and the parser: well-formed, LF line ends, NFC, no invisible characters. */
export function normalize(text: string): string {
  return sanitize(text).normalize("NFC");
}

/** `<!-- ... -->` removed, an unclosed one to the end of the text (a renderer hides it the same way). Linear: no regular expression. */
export function stripHtmlComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("<!--", from);
    if (open < 0) return out + text.slice(from);
    out += text.slice(from, open);
    const close = text.indexOf("-->", open + 4);
    if (close < 0) return out;
    from = close + 3;
  }
}
