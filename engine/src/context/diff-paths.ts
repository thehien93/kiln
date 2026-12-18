import { sanitize } from "./fence.ts";

/**
 * Path tokens of `git diff` headers. Git prints a path plain, or C-quoted when it holds a control character, a
 * double quote, a backslash or (with the default core.quotePath) a byte above 0x7f. Only git's own quoting is
 * accepted: the escapes \a \b \f \n \r \t \v \\ \" and three-digit octal \ooo (first digit 0 to 3). Anything else
 * in a quoted token, or a plain token that git would have quoted, is refused.
 *
 * A name is compared as its raw bytes (`key`, one character per byte), never as decoded text: two different
 * invalid UTF-8 names would both decode to U+FFFD and look equal. A name is shown through `label`, which is
 * always one line.
 */
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
const OCTAL = /^[0-3][0-7]{2}$/;
const UNSAFE_PLAIN = /[\u0000-\u001f\u007f"\\]/;
const SHOWN_ESCAPES: Readonly<Record<number, string>> = { 7: "\\a", 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" };

function unquote(token: string): Buffer | undefined {
  if (!token.endsWith('"')) return undefined; // the caller checked the opening quote
  const chars = Array.from(token.slice(1, -1));
  const bytes: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "\\") {
      const next = chars[i + 1] ?? "";
      const octal = chars.slice(i + 1, i + 4).join("");
      if (OCTAL.test(octal)) { bytes.push(parseInt(octal, 8)); i += 3; continue; }
      const e = ESCAPES[next];
      if (e === undefined) return undefined;
      bytes.push(e);
      i += 1;
    } else if (UNSAFE_PLAIN.test(c)) return undefined; // a raw quote, control character or DEL: git would have escaped it
    else bytes.push(...Buffer.from(c, "utf8"));
  }
  return Buffer.from(bytes);
}

/** The raw bytes of one plain or quoted token, or undefined when it is neither. */
export function pathToken(token: string): Buffer | undefined {
  if (token.startsWith('"')) return unquote(token);
  return UNSAFE_PLAIN.test(token) ? undefined : Buffer.from(token, "utf8");
}

/** The bytes after the prefix; `/dev/null` gives null; anything else is undefined. */
export function prefixed(token: string, prefix: "a/" | "b/"): Buffer | null | undefined {
  if (token === "/dev/null") return null;
  const p = pathToken(token);
  return p !== undefined && p.length > 2 && p.subarray(0, 2).toString("latin1") === prefix ? p.subarray(2) : undefined;
}

/** The comparison form of a name: one character per byte. */
export const keyOf = (bytes: Buffer): string => bytes.toString("latin1");

/**
 * How a name is shown in a list, a log or the brief: the name itself when it is valid UTF-8 without control,
 * hidden or line-separating characters, else git's quoted spelling (non-ASCII bytes as octal), so one name is
 * always one line and two different names never look the same.
 */
export function labelOf(bytes: Buffer): string {
  let text: string | null = null;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    text = null;
  }
  // sanitize drops controls, \r, U+2028, U+2029, bidi and zero-width characters, so any of them differs; it keeps \t and \n.
  if (text !== null && sanitize(text) === text && !/[\t\n]/.test(text)) return text;
  let out = '"';
  for (const b of bytes) out += SHOWN_ESCAPES[b] ?? (b < 0x20 || b >= 0x7f ? `\\${b.toString(8).padStart(3, "0")}` : String.fromCharCode(b));
  return `${out}"`;
}

export type Pair = { a: string; b: string; label: string };

/** Every way to split `a/X b/Y` into two valid tokens. Plain names may hold spaces, so there can be more than one. */
export function splitPair(rest: string): Pair[] {
  const out: Pair[] = [];
  for (let i = rest.indexOf(" "); i >= 0; i = rest.indexOf(" ", i + 1)) {
    const a = prefixed(rest.slice(0, i), "a/");
    const b = prefixed(rest.slice(i + 1), "b/");
    if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) out.push({ a: keyOf(a), b: keyOf(b), label: labelOf(b) });
  }
  return out;
}

/** The `Binary files L and R differ` form: either side may be /dev/null (null). One entry per way to split it. */
export function binarySides(rest: string): { a: string | null | undefined; b: string | null | undefined }[] {
  const key = (x: Buffer | null | undefined): string | null | undefined => (x === null || x === undefined ? x : keyOf(x));
  const out: { a: string | null | undefined; b: string | null | undefined }[] = [];
  for (let i = rest.indexOf(" and "); i >= 0; i = rest.indexOf(" and ", i + 1)) {
    out.push({ a: key(prefixed(rest.slice(0, i), "a/")), b: key(prefixed(rest.slice(i + 5), "b/")) }); // an undefined side never matches in the caller
  }
  return out;
}
