import { sanitize } from "../context/fence.ts";

/** A setup log is untrusted (a head prints it): bound it in bytes, redact it, show it on safe characters. */
export const RAW_LOG_MAX_BYTES = 1024 * 1024;
export const FINDINGS_MAX_BYTES = 16 * 1024;

/** The last `max` bytes of `text`, never splitting a UTF-8 character. */
export function tailBytes(text: string, max: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= max) return text;
  let start = buf.length - max;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

/**
 * Cap the raw input (memory only), sanitize (context/fence.ts: ANSI, C0 and C1 controls, bidi, zero-width), THEN redact (the
 * caller's redactor, required: a hidden character inside a secret cannot hide it), and cut to FINDINGS_MAX_BYTES last.
 */
export function boundLog(raw: string, redact: (t: string) => string): string {
  const capped = tailBytes(raw, RAW_LOG_MAX_BYTES);
  const clean = redact(sanitize(capped));
  return tailBytes(clean, FINDINGS_MAX_BYTES);
}
