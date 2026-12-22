import { makePartMasker } from "../../git/env.ts";

const SECRET_NAME = /key|token|secret|password|passwd|credential|auth/i;
const BASE64_LEAD_SKIP = [0, 2, 3];
const MIN_VARIANT = 8;
const MARK = "[redacted]";

/** The base64 text a secret leaves inside a longer base64 string, for each of the three byte alignments. */
function base64Variants(secret: string): string[] {
  const bytes = Buffer.from(secret, "utf8");
  const out: string[] = [];
  for (let lead = 0; lead < 3; lead++) {
    let text = Buffer.concat([Buffer.alloc(lead), bytes]).toString("base64");
    const rem = (lead + bytes.length) % 3;
    // The last group depends on the bytes that follow the secret: drop the characters that are not fixed by it.
    text = rem === 1 ? text.slice(0, -3) : rem === 2 ? text.slice(0, -2) : text;
    text = text.slice(BASE64_LEAD_SKIP[lead] ?? 0);
    if (text.length >= MIN_VARIANT) out.push(text);
  }
  return out;
}

/**
 * Returns a function that masks every secret-looking env value in a text, in its raw form and as base64 (all three
 * alignments, also url-safe). A value counts as secret when its name looks like one (4+ characters) or when it is
 * long (20+, not a path). Parts of a secret are masked too (see makePartMasker): a text can reach us cut. Used on
 * everything that comes back from an agent: keys travel in env only and must never come back out in results.
 */
export function makeRedactor(env: Readonly<Record<string, string>>): (text: string) => string {
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if ((SECRET_NAME.test(name) && value.length >= 4) || (value.length >= 20 && !value.includes("/"))) {
      secrets.add(value);
      for (const v of base64Variants(value)) {
        secrets.add(v);
        secrets.add(v.replace(/\+/g, "-").replace(/\//g, "_"));
      }
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  const maskPart = makePartMasker(ordered, MARK);
  return (text) => {
    let out = text;
    for (const s of ordered) out = out.split(s).join(MARK);
    return maskPart(out);
  };
}
