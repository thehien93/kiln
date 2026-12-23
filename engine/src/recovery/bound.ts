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

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g;

/**
 * Cap the raw input, redact (the caller's redactor, required), strip control characters, then cap the result, so that
 * a log of any size gives at most FINDINGS_MAX_BYTES and never a secret the redactor knows.
 */
export function boundLog(raw: string, redact: (t: string) => string): string {
  const capped = tailBytes(raw, RAW_LOG_MAX_BYTES);
  const clean = redact(capped).replace(CONTROL, "?");
  return tailBytes(clean, FINDINGS_MAX_BYTES);
}
