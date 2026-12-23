// Order matters: string-type sequences (OSC, DCS, ...) first, then CSI, then a lone ESC with its next byte,
// then every remaining control or bidi-control character.
const STRING_SEQ = /(?:\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g;
const CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]?/g;
const LONE_ESC = /\u001b[\s\S]?/g;
const WHITESPACE_CONTROLS = /[\t\n\r\v\f]/g;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export const MAX_TEXT = 200;

/**
 * Text that came from a ticket, an agent or a container is untrusted: remove every terminal control sequence
 * (colors, cursor moves, OSC titles and hyperlinks, 8-bit CSI), turn line breaks into spaces and cut it short, so
 * printing it cannot move the cursor, rewrite the screen or hide other lines.
 */
export function cleanText(value: unknown, max: number = MAX_TEXT): string {
  const s = typeof value === "string" ? value : String(value);
  const out = s.replace(STRING_SEQ, "").replace(CSI, "").replace(LONE_ESC, "").replace(WHITESPACE_CONTROLS, " ").replace(CONTROLS, "");
  const chars = Array.from(out);
  return chars.length > max ? `${chars.slice(0, max).join("")}...` : out;
}

/** `cleanText` plus the characters markdown would interpret, for the daily report. */
export function markdownText(value: unknown, max: number = MAX_TEXT): string {
  return cleanText(value, max).replace(/[\\`*_{}[\]<>()#+!|~&]/g, (c) => `\\${c}`);
}
