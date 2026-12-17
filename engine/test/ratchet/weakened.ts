// Finds weakened tests (docs/lessons/review-lessons.md G2, L14, L15) in whole-file text, so a reformatted,
// multi-line or aliased form is caught as well as the one-line form. Not a parser: comments and the contents
// of strings, templates and regex literals are blanked first (same length, so offsets map to lines), then the
// code is matched structurally. A finding errs on the side of flagging.

const RUNNERS = "(?:test|it|describe|suite)";
const REGEX_BEFORE = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);

/** Same-length copy of `src` with comments turned into spaces and literal contents into `_` (delimiters kept). */
export function blank(src: string): string {
  const out = src.split("");
  const fill = (from: number, to: number, ch: string): void => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = ch;
  };
  let i = 0;
  let prev = "";
  while (i < src.length) {
    const c = src[i] as string;
    const next = src[i + 1];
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
    } else if (c === '"' || c === "'" || c === "`") {
      const stop = endOfQuoted(src, i, c);
      fill(i + 1, stop - 1, "_");
      i = stop;
      prev = c;
    } else if (c === "/" && REGEX_BEFORE.has(prev)) {
      const stop = endOfRegex(src, i);
      fill(i + 1, stop - 1, "_");
      i = stop;
      prev = "/";
    } else {
      if (!/\s/.test(c)) prev = /[\w$]/.test(c) ? "a" : c;
      i++;
    }
  }
  return out.join("");
}

function endOfQuoted(src: string, start: number, q: string): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") i += 2;
    else if (src[i] === q) return i + 1;
    else if (q !== "`" && src[i] === "\n") return i;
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
function closeOf(code: string, open: number): number {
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
function openOf(code: string, close: number): number {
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
function topLevel(code: string, from: number, to: number): Array<[number, number]> {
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

/** A skip value is allowed only as `<condition> && "reason"` or `<condition> ? "reason" : false`. */
function conditionalWithReason(value: string): boolean {
  const v = value.trim();
  return /&&\s*(["'`])_*\1$/.test(v) || /\?\s*(["'`])_*\1\s*:\s*(?:false|undefined)$/.test(v);
}

function optionProblems(src: string, code: string, open: number): string[] {
  const out: string[] = [];
  for (const [a, b] of topLevel(code, open + 1, closeOf(code, open) - 1)) {
    // The key from the source (a quoted key is blanked in `code`), the value from `code`, which has the same offsets.
    const k = /^\s*(?:(["'`])\s*(only|skip|todo)\s*\1|(only|skip|todo))\s*:/.exec(src.slice(a, b));
    const m = k === null ? null : [k[0], k[1], k[2], k[3], code.slice(a + k[0].length, b)];
    if (m === null) {
      if (/^\s*\.\.\./.test(code.slice(a, b))) out.push("spread in test options");
      continue;
    }
    const key = m[2] ?? m[3];
    const value = (m[4] ?? "").trim();
    if (key !== "skip" && value !== "false") out.push(`${key} option`);
    if (key === "skip" && value !== "false" && !conditionalWithReason(value)) out.push("skip without a condition and a reason");
  }
  return out;
}

/** True when the call at `at` is the direct body of an `if (...)`, with or without braces. */
function guardedByIf(code: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i] as string)) i--;
  if (code[i] === "{") {
    i--;
    while (i >= 0 && /\s/.test(code[i] as string)) i--;
  }
  if (code[i] !== ")") return false;
  const open = openOf(code, i);
  return open > 0 && /\bif\s*$/.test(code.slice(Math.max(0, open - 8), open));
}

export interface Weakened { offset: number; reason: string }

export function findWeakened(src: string): Weakened[] {
  const code = blank(src);
  const out: Weakened[] = [];
  const add = (offset: number, reason: string): void => { out.push({ offset, reason }); };
  for (const m of code.matchAll(new RegExp(`\\b${RUNNERS}\\s*\\.\\s*(only|skip|todo)\\b`, "g"))) {
    add(m.index ?? 0, `${m[1]} on a test function`);
  }
  for (const m of code.matchAll(/\[\s*(["'`])_*\1\s*\]\s*(\(|`)/g)) {
    const q = code.indexOf(m[1] as string, m.index ?? 0);
    const name = src.slice(q + 1, code.indexOf(m[1] as string, q + 1)).trim();
    if (["only", "skip", "todo"].includes(name)) add(m.index ?? 0, `computed ${name}`);
  }
  for (const m of code.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\.\s*(only|skip|todo)\s*(\(|`)/g)) {
    const at = m.index ?? 0;
    if (new RegExp(`^${RUNNERS}$`).test(m[1] as string)) continue;
    if (m[2] === "only" || m[3] === "`") { add(at, `${m[2]} call`); continue; }
    const open = at + m[0].length - 1;
    const empty = code.slice(open + 1, closeOf(code, open) - 1).trim() === "";
    if (empty || !guardedByIf(code, at)) add(at, `${m[2]} call without an if condition and a reason`);
  }
  for (const m of code.matchAll(new RegExp(`\\b${RUNNERS}\\s*\\(`, "g"))) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const args = topLevel(code, open + 1, closeOf(code, open) - 1);
    if (args.length < 3) continue;
    const [a] = args[1] as [number, number];
    const second = code.slice(a, (args[1] as [number, number])[1]).trim();
    const brace = code.indexOf("{", a);
    if (second.startsWith("{")) out.push(...optionProblems(src, code, brace).map((reason) => ({ offset: brace, reason })));
    else add(a, "test options not given as an inline object");
  }
  return out.sort((x, y) => x.offset - y.offset);
}

export function lineOf(src: string, offset: number): number {
  return src.slice(0, offset).split("\n").length;
}
