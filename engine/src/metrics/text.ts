import { clip, sanitize } from "../context/fence.ts";

export const MAX_TEXT = 200;

/**
 * Text that came from a ticket, an agent or a container, for one line of output: the shared `sanitize()` removes
 * terminal sequences and hidden characters, line breaks and tabs become spaces, and the result is cut to `max`
 * characters with the shared marker. There is no redaction step: this read-only code holds no secret list, and
 * the text was redacted where it entered the engine.
 */
export function cleanText(value: unknown, max: number = MAX_TEXT): string {
  const one = sanitize(typeof value === "string" ? value : String(value)).replace(/[\n\t]/g, " ");
  return clip(one, max).text;
}

/** `cleanText` plus the characters markdown would interpret, for the daily report. */
export function markdownText(value: unknown, max: number = MAX_TEXT): string {
  return cleanText(value, max).replace(/[\\`*_{}[\]<>()#+!|~&]/g, (c) => `\\${c}`);
}
