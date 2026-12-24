import { sanitize } from "../context/fence.ts";

/** A setup log is untrusted (a head prints it): bound it in bytes, redact it, show it on safe characters. */
export const RAW_LOG_MAX_BYTES = 1024 * 1024;
export const FINDINGS_MAX_BYTES = 16 * 1024;
export const CUT_MARKER = "[log cut: earlier output discarded]\n";
export const CUT_NO_LINE_MARKER = "[log cut: the kept part had no line break, all of it discarded]";

/** The last `max` bytes of `text`, never splitting a UTF-8 character. */
export function tailBytes(text: string, max: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max) return text;
  let start = buf.length - max;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

const LINE_BREAK = /[\n\r\u0085\u2028\u2029]/;
const PEM_END = /-----END [A-Z0-9 ]+-----[^\n]*\n?/;
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]+-----/;

/**
 * Where a log was cut from its front, its first line may start inside a secret, and a redactor cannot see a secret
 * that lost its start. So, in the RAW text (before sanitize hides or removes anything): drop up to the first line
 * break (all of it when there is none), and drop through an END line of a PEM block whose BEGIN was cut away.
 * The runner of the real verify container cuts too (`logTail`); the cut here is the one this module owns.
 */
export function dropCutHead(kept: string): string {
  const m = LINE_BREAK.exec(kept);
  if (m === null) return CUT_NO_LINE_MARKER;
  let rest = kept.slice(m.index + 1);
  for (;;) {
    const end = PEM_END.exec(rest);
    if (end === null) break;
    const begin = PEM_BEGIN.exec(rest);
    if (begin !== null && begin.index < end.index) break;
    rest = rest.slice(end.index + end[0].length);
  }
  return CUT_MARKER + rest;
}

/**
 * Cap the raw input at `rawMax` bytes from the end (and make that cut safe, see dropCutHead), sanitize (context/fence.ts:
 * ANSI, C0 and C1 controls, bidi, zero-width), THEN redact (the caller's redactor, required: a hidden character inside a
 * secret cannot hide it), and cut to FINDINGS_MAX_BYTES last (after redaction, so that cut cannot leave a secret's end).
 */
export function boundLog(raw: string, redact: (t: string) => string, rawMax = RAW_LOG_MAX_BYTES): string {
  const kept = tailBytes(raw, rawMax);
  const safe = kept === raw ? raw : dropCutHead(kept);
  return tailBytes(redact(sanitize(safe)), FINDINGS_MAX_BYTES);
}
