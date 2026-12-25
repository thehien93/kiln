import { sanitize } from "../context/fence.ts";

/** At most `max` bytes of UTF-8, never a cut character. */
export function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let end = max;
  const buf = Buffer.from(text);
  // A continuation byte (10xxxxxx) means the cut is inside a character: step back to its first byte.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Text from outside (a comment, a commit message, a slot error) that a person will read: sanitize, then redact, then cut in
 * bytes (L146, L149: never cut before the redactor has seen the whole text). The only way the ports make a text for a
 * person, so a call that forgets a step does not exist.
 */
export function cleanForPerson(text: string, redact: (t: string) => string, maxBytes: number): string {
  return cutBytes(redact(sanitize(text)), maxBytes);
}
