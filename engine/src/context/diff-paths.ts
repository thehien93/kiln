/**
 * Path tokens of `git diff` headers. Git prints a path plain, or C-quoted when it holds a control character, a
 * double quote, a backslash or (with the default core.quotePath) a byte above 0x7f. Only git's own quoting is
 * accepted: the escapes \a \b \f \n \r \t \v \\ \" and three-digit octal \ooo (first digit 0 to 3). Anything else
 * in a quoted token, or a plain token that git would have quoted, is refused.
 */
const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
const OCTAL = /^[0-3][0-7]{2}$/;
const UNSAFE_PLAIN = /[\u0000-\u001f\u007f"\\]/;

function unquote(token: string): string | undefined {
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
  return new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));
}

/** The decoded path of one plain or quoted token, or undefined when it is neither. */
export function pathToken(token: string): string | undefined {
  if (token.startsWith('"')) return unquote(token);
  return UNSAFE_PLAIN.test(token) ? undefined : token;
}

/** `a/x` with prefix `a/` gives `x`; `/dev/null` gives null; anything else is undefined. */
export function prefixed(token: string, prefix: "a/" | "b/"): string | null | undefined {
  if (token === "/dev/null") return null;
  const p = pathToken(token);
  return p !== undefined && p.startsWith(prefix) && p.length > prefix.length ? p.slice(prefix.length) : undefined;
}

export type Pair = { a: string; b: string };

/** Every way to split `a/X b/Y` into two valid tokens. Plain names may hold spaces, so there can be more than one. */
export function splitPair(rest: string): Pair[] {
  const out: Pair[] = [];
  for (let i = rest.indexOf(" "); i >= 0; i = rest.indexOf(" ", i + 1)) {
    const a = prefixed(rest.slice(0, i), "a/");
    const b = prefixed(rest.slice(i + 1), "b/");
    if (typeof a === "string" && typeof b === "string") out.push({ a, b });
  }
  return out;
}

/** The `Binary files L and R differ` form: either side may be /dev/null (null). One entry per way to split it. */
export function binarySides(rest: string): { a: string | null | undefined; b: string | null | undefined }[] {
  const out: { a: string | null | undefined; b: string | null | undefined }[] = [];
  for (let i = rest.indexOf(" and "); i >= 0; i = rest.indexOf(" and ", i + 1)) {
    const a = prefixed(rest.slice(0, i), "a/");
    const b = prefixed(rest.slice(i + 5), "b/");
    out.push({ a, b }); // an undefined side (not a valid path) never matches in the caller
  }
  return out;
}
