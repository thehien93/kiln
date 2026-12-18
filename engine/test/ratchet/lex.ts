// Lexing helpers for the weakened-test scan (weakened.ts). Not a parser: comments and the contents of strings,
// templates and regex literals are blanked (same length, so offsets map to lines); `${...}` expressions stay code.

const REGEX_BEFORE = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);

/** A `/` after one of these words starts a regex literal; a property of the same name (`x.in / 2`) does not count. */
const REGEX_AFTER_WORD = /(?<![\w$.])(?:return|typeof|case|in|instanceof|delete|void|throw|new|else|do|yield|await)\s*$/;

function regexStarts(src: string, at: number, prev: string): boolean {
  const before = src.slice(Math.max(0, at - 20), at);
  return prev === "a" ? REGEX_AFTER_WORD.test(before) : REGEX_BEFORE.has(prev) && !/(?:\+\+|--)\s*$/.test(before);
}

/**
 * Same-length copy of `src` with comments turned into spaces and literal contents into `_` (delimiters kept).
 * The `${...}` expressions of a template stay code, so a test call hidden inside one is still seen.
 */
export function blank(src: string): string {
  const out = src.split("");
  const fill = (from: number, to: number, ch: string): void => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = ch;
  };
  scanCode(src, 0, false, fill);
  return out.join("");
}

type Fill = (from: number, to: number, ch: string) => void;

/** Blanks code from `start`; with `inTemplate`, stops after the `}` that closes a `${` and returns that index. */
function scanCode(src: string, start: number, inTemplate: boolean, fill: Fill): number {
  let i = start;
  let prev = "";
  let depth = 0;
  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
    if (inTemplate && c === "}" && depth === 0) return i + 1;
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      fill(i, stop, " ");
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      fill(i, stop, " ");
      i = stop;
    } else if (c === "`") {
      i = scanTemplate(src, i, fill);
      prev = c;
    } else if (c === '"' || c === "'") {
      const stop = endOfQuoted(src, i, c);
      fill(i + 1, stop - 1, "_");
      i = stop;
      prev = c;
    } else if (c === "/" && regexStarts(src, i, prev)) {
      const stop = endOfRegex(src, i);
      fill(i + 1, stop - 1, "_");
      i = stop;
      prev = "/";
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      if (!/\s/.test(c)) prev = /[\w$]/.test(c) ? "a" : c;
      i++;
    }
  }
  return i;
}

/** Blanks the literal parts of the template at `start` and scans its `${...}` parts as code; returns its end. */
function scanTemplate(src: string, start: number, fill: Fill): number {
  let i = start + 1;
  let from = i;
  while (i < src.length) {
    if (src[i] === "\\") i += 2;
    else if (src[i] === "`") { fill(from, i, "_"); return i + 1; }
    else if (src[i] === "$" && src[i + 1] === "{") {
      fill(from, i, "_");
      i = scanCode(src, i + 2, true, fill);
      from = i;
    } else i++;
  }
  fill(from, src.length, "_");
  return src.length;
}

function endOfQuoted(src: string, start: number, q: string): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") i += src.startsWith("\r\n", i + 1) ? 3 : 2;
    else if (src[i] === q) return i + 1;
    else if (src[i] === "\n") return i;
    else i++;
  }
  return src.length;
}

function endOfRegex(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length && src[i] !== "\n") {
    const c = src[i];
    if (c === "\\") i += 2;
    else if (c === "[") { inClass = true; i++; }
    else if (c === "]") { inClass = false; i++; }
    else if (c === "/" && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i] as string)) i++;
      return i;
    } else i++;
  }
  return i;
}

/** Index just past the bracket that closes the one at `open`, in blanked code. */
export function closeOf(code: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < code.length; i++) {
    const c = code[i] as string;
    if (c in pairs) stack.push(pairs[c] as string);
    else if (c === ")" || c === "}" || c === "]") {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return code.length;
}

/** Index of the bracket that opens the one closing at `close`, in blanked code; -1 when unbalanced. */
export function openOf(code: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = code[i];
    if (c === ")" || c === "}" || c === "]") depth++;
    else if (c === "(" || c === "{" || c === "[") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits the top level of an object or argument list (without its brackets) at commas. */
export function topLevel(code: string, from: number, to: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let start = from;
  for (let i = from; i < to; i++) {
    const c = code[i] as string;
    if (c === "(" || c === "{" || c === "[") i = closeOf(code, i) - 1;
    else if (c === ",") { parts.push([start, i]); start = i + 1; }
  }
  if (code.slice(start, to).trim() !== "") parts.push([start, to]);
  return parts;
}
