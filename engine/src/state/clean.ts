import { fence, sanitize } from "../context/fence.ts";

declare const cleaned: unique symbol;

/**
 * Text that was made safe to store, show or put in a prompt: invisible characters out, secrets redacted, cut. The type is
 * the proof. The ONLY places that make one are in this file (`cleanText`, `say`, `word`): the single cast below is the
 * only `as CleanText` in the engine, and a ratchet (test/ratchet/clean-text.test.ts) keeps it that way and keeps every
 * other file in run/ and state/ from importing the modules that hold `sanitize` and the redactor. A function that writes
 * free text takes `CleanText`, so the typecheck finds a call that forgot to clean.
 */
export type CleanText = string & { readonly [cleaned]: true };

const brand = (s: string): CleanText => s as CleanText;

/** sanitize, THEN redact (a secret split by a zero-width character is found), THEN cut to `max` UTF-8 bytes at a character boundary. */
export function cleanText(text: string, redact: (t: string) => string, max: number): CleanText {
  const out = redact(sanitize(text));
  let bytes = 0;
  let end = 0;
  for (const ch of out) {
    bytes += Buffer.byteLength(ch);
    if (bytes > max) break;
    end += ch.length;
  }
  return brand(out.slice(0, end));
}

const WORD = /^[A-Za-z0-9_.:#/+@=-]{0,200}$/;

/** A token the engine made itself (a sha, a run label, a state, a reason code, a model name). Anything else is a programming error. */
export function word(s: string): CleanText {
  if (!WORD.test(s)) throw new RangeError(`not an engine token: ${JSON.stringify(s.slice(0, 40))}`);
  return brand(s);
}

/** The engine's own sentence: literal text, with only clean text, numbers and booleans put into it. */
export function say(strings: TemplateStringsArray, ...parts: readonly (CleanText | number | boolean)[]): CleanText {
  let out = strings[0] ?? "";
  parts.forEach((p, i) => { out += String(p) + (strings[i + 1] ?? ""); });
  return brand(out);
}

/** Clean pieces joined with a clean separator. */
export const joinClean = (parts: readonly CleanText[], sep: CleanText): CleanText => brand(parts.join(sep));

/** `fence` of clean text: the block keeps the text inert (its delimiter comes from its own hash), the result is clean text. */
export const fenceClean = (label: string, text: CleanText): CleanText => brand(fence(label, text));
