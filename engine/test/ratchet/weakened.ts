// Finds weakened tests (docs/lessons/review-lessons.md G2, L14, L15, L19, L21-L23) with an allow-list: the
// words skip/only/todo may appear in test code only in a few checked forms. Lexing is in lex.ts.

import { blank, closeOf, openOf, topLevel } from "./lex.ts";

export { blank } from "./lex.ts";

/** A skip value is allowed only as `<condition> && "reason"` or `<condition> ? "reason" : false`. */
function conditionalWithReason(value: string): boolean {
  const v = value.trim();
  const m = /^([\s\S]+?)\s*&&\s*(["'`])_+\2$/.exec(v) ?? /^([\s\S]+?)\s*\?\s*(["'`])_+\2\s*:\s*(?:false|undefined)$/.exec(v);
  return m !== null && notConstant(m[1] as string);
}

/** A condition must read something: an identifier other than a literal keyword (so `true`, `!!1`, `(1)` fail). */
function notConstant(condition: string): boolean {
  return [...condition.matchAll(/[A-Za-z_$][\w$]*/g)].some((w) => !["true", "false", "null", "undefined", "NaN", "Infinity", "void", "typeof"].includes(w[0]));
}

const KEY = /^\s*(?:\[\s*(["'`])\s*(only|skip|todo)\s*\1\s*\]|(["'`])\s*(only|skip|todo)\s*\3|(only|skip|todo))\s*(:|$)/;
/** A bare identifier's value: its `const/let/var` initializer in the same file, else marked unresolved. */
function resolve(code: string, value: string, at: number): Resolved {
  if (!/^[A-Za-z_$][\w$]*$/.test(value) || ["true", "false", "undefined"].includes(value)) return { text: value, at };
  const m = new RegExp(`\\b(?:const|let|var)\\s+(${value.replace(/\$/g, "\\$")})\\s*=\\s*([^;\\n]+)`).exec(code);
  if (m === null) return { text: `<unresolved ${value}>`, at };
  const start = m.index ?? 0;
  return { text: (m[2] as string).trim(), at: start + (m[0] as string).length - (m[2] as string).length, nameAt: start + (m[0] as string).indexOf(m[1] as string) };
}

interface Resolved { text: string; at: number; nameAt?: number }

/** A reason string made only of whitespace is no reason (checked on the source; `code` has blanked it). */
function blankReason(src: string, at: number, text: string): boolean {
  return !literalsReadable(src.slice(at, at + text.length + 2));
}

/** Every string literal in `text` holds a letter: blank, escaped-whitespace (`"\\t"`, `"\\u0020"`) or empty reasons fail. */
function literalsReadable(text: string): boolean {
  return [...text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].every((m) => /[A-Za-z]/.test((m[2] as string).replace(/\\(?:u\{?[0-9a-fA-F]+\}?|x[0-9a-fA-F]{2}|.)/g, "")));
}

export const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "new", "in", "of", "else", "do"]);

interface Part { key: string; keyAt: number; nameAt?: number; problem?: string }

/** One `key: value` part of a test call's options object, when its key is skip/only/todo. */
function checkPart(src: string, code: string, a: number, b: number): Part | undefined {
  // The key from the source (a quoted key is blanked in `code`); the value from `code`, which has the same offsets.
  const k = KEY.exec(src.slice(a, b));
  if (k === null) return undefined;
  const key = (k[2] ?? k[4] ?? k[5]) as string;
  const keyAt = a + src.slice(a, b).indexOf(key);
  const raw = k[6] === ":" ? code.slice(a + k[0].length, b) : key;
  const r = resolve(code, raw.trim(), k[6] === ":" ? a + k[0].length + (raw.length - raw.trimStart().length) : a);
  if (r.text === "false") return { key, keyAt, nameAt: r.nameAt };
  if (key !== "skip") return { key, keyAt, problem: `${key} option` };
  if (!conditionalWithReason(r.text) || blankReason(src, r.at, r.text)) return { key, keyAt, problem: "skip without a condition and a reason" };
  return { key, keyAt, nameAt: r.nameAt };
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
  return open > 0 && /\bif\s*$/.test(code.slice(Math.max(0, open - 8), open)) && notConstant(code.slice(open + 1, i));
}

/** The local names of the test functions: the four names, `x as y` imports and `const y = test` aliases. */
function runnerNames(code: string): Set<string> {
  const names = new Set(["test", "it", "describe", "suite"]);
  for (const m of code.matchAll(/\b(?:test|it|describe|suite)\s+as\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1] as string);
  for (let grew = true; grew;) {
    grew = false;
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*(?=[;,\n)])/g)) {
      if (names.has(m[2] as string) && !names.has(m[1] as string)) { names.add(m[1] as string); grew = true; }
    }
  }
  return names;
}

/** The object of a member access ending just before `at`: an identifier, or the inside of `( ... )`. */
function objectBefore(code: string, at: number): string {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i] as string)) i--;
  if (code[i] === ")") {
    const open = openOf(code, i);
    return code.slice(open + 1, i).trim();
  }
  const m = /([A-Za-z_$][\w$]*)$/.exec(code.slice(0, i + 1));
  return m === null ? "" : (m[1] as string);
}

/** Start offset of the member object ending just before `at` (an identifier or a parenthesised expression). */
function objectStart(code: string, at: number): number {
  let i = at - 1;
  while (i >= 0 && /\s/.test(code[i] as string)) i--;
  if (code[i] === ")") return openOf(code, i);
  while (i >= 0 && /[\w$]/.test(code[i] as string)) i--;
  return i + 1;
}

/** Names of test contexts: parameters typed `TestContext` and the first parameter of a callback given to a test call. */
function contextNames(code: string, runners: Set<string>): Set<string> {
  const names = new Set<string>();
  for (const m of code.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*(?:[\w$]+\.)?TestContext\b/g)) names.add(m[1] as string);
  for (const m of code.matchAll(/\b(?:test|it|describe|suite)\s*\([^]{0,200}?(?:async\s*)?(?:function\s*[\w$]*\s*)?\(\s*([A-Za-z_$][\w$]*)\s*(?:[:,)])/g)) {
    names.add(m[1] as string);
  }
  // A body defined apart and passed by name: `const body = async (c) => ...; test("x", body)`.
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!runners.has(m[1] as string)) continue;
    const open = (m.index ?? 0) + (m[0] as string).length - 1;
    for (const [a, b] of topLevel(code, open + 1, closeOf(code, open) - 1)) {
      const name = code.slice(a, b).trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      const esc = name.replace(/\$/g, "\\$");
      const def = new RegExp(`(?:\\b(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s*)?(?:function\\s*[\\w$]*\\s*)?\\(?|\\bfunction\\s*\\*?\\s*${esc}\\s*\\()\\s*([A-Za-z_$][\\w$]*)`).exec(code);
      if (def !== null) names.add(def[1] as string);
    }
  }
  return names;
}

export interface Weakened { offset: number; reason: string }

interface Scan { allowed: Set<number>; problems: Weakened[] }

/** A: the keys of an inline options object of a test call, with an allowed value, and the `const` a shorthand key resolves to. */
function testCallOptions(src: string, code: string, runners: Set<string>, scan: Scan): void {
  const objects = new Set([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g)].map((m) => m[1] as string));
  for (const m of code.matchAll(/([\w$)\]])\s*(?:\?\.\s*)?\(/g)) {
    const open = (m.index ?? 0) + (m[0] as string).length - 1;
    const word = /([A-Za-z_$][\w$]*)\s*$/.exec(code.slice(0, (m.index ?? 0) + 1))?.[1] ?? "";
    const callee = objectBefore(code, (m.index ?? 0) + 1).split(/[.\s]/).pop() ?? "";
    if (KEYWORDS.has(word) || !(runners.has(word) || runners.has(callee))) continue;
    const args = topLevel(code, open + 1, closeOf(code, open) - 1);
    for (const [a, b] of args) {
      const arg = code.slice(a, b).trim();
      if (objects.has(arg)) scan.problems.push({ offset: a, reason: "test options not given as an inline object" });
      if (!arg.startsWith("{")) continue;
      const brace = code.indexOf("{", a);
      for (const [pa, pb] of topLevel(code, brace + 1, closeOf(code, brace) - 1)) {
        if (/^\s*(?:\.\.\.|\[)/.test(code.slice(pa, pb)) && KEY.exec(src.slice(pa, pb)) === null) {
          scan.problems.push({ offset: pa, reason: "spread or computed key in test options" });
        }
        const part = checkPart(src, code, pa, pb);
        if (part === undefined) continue;
        if (part.problem !== undefined) { scan.problems.push({ offset: part.keyAt, reason: part.problem }); continue; }
        scan.allowed.add(part.keyAt);
        if (part.nameAt !== undefined) scan.allowed.add(part.nameAt);
      }
    }
    if (args.length >= 3 && !code.slice((args[1] as [number, number])[0], (args[1] as [number, number])[1]).trim().startsWith("{")) {
      scan.problems.push({ offset: (args[1] as [number, number])[0], reason: "test options not given as an inline object" });
    }
  }
}

/** C: `if (<condition>) ctx.skip("reason")`, where ctx is a test context and the reason is not blank. */
function guardedContextSkips(src: string, code: string, contexts: Set<string>, scan: Scan): void {
  for (const m of code.matchAll(/\.\s*skip\s*\(/g)) {
    const at = m.index ?? 0;
    if (!contexts.has(objectBefore(code, at)) || !guardedByIf(code, objectStart(code, at))) continue;
    const open = at + (m[0] as string).length - 1;
    const arg = src.slice(open + 1, closeOf(code, open) - 1).trim();
    if (arg === "" || !literalsReadable(arg)) continue;
    scan.allowed.add(at + (m[0] as string).indexOf("skip"));
  }
}

/** A call right after `]`: direct, optional, non-null, parenthesised, tagged template, or through call/apply/bind. */
const CALLED = /^[\s)!]*(?:(?:\?\.\s*)?\(|`|(?:\?\.|\.)\s*(?:call|apply|bind)\b)/;

/**
 * Spellings that hide a word (L44): an escape in an identifier or a string, any computed member of a test function,
 * and a call through a computed member of any object. The object is not guessed: each guess misses the next shape.
 */
function disguised(src: string, code: string, runners: Set<string>): Weakened[] {
  const out: Weakened[] = [];
  for (const m of code.matchAll(/\\/g)) out.push({ offset: m.index ?? 0, reason: "escape in an identifier" });
  for (const m of code.matchAll(/(["'`])[_\s]*\1/g)) {
    const at = m.index ?? 0;
    const text = src.slice(at + 1, at + (m[0] as string).length - 1);
    if (text.includes("\\") && /^\s*(?:skip|only|todo)\s*$/.test(decodeEscapes(text))) out.push({ offset: at, reason: "escaped word as a string" });
  }
  for (const m of code.matchAll(/(?:\?\.\s*)?\[/g)) {
    const at = m.index ?? 0;
    const end = closeOf(code, at + (m[0] as string).length - 1);
    if (runners.has(objectBefore(code, at))) out.push({ offset: at, reason: "computed member of a test function" });
    else if (CALLED.test(code.slice(end, end + 80))) out.push({ offset: at, reason: "call through a computed member" });
  }
  return out;
}

/** The value of a JS string body: unicode, hex and octal escapes, line continuations, and `\\k` for `k`. */
function decodeEscapes(text: string): string {
  return text.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([0-7]{1,3})|(\r\n|[^]))/g, (_all, braced, four, hex, octal, other) => {
    const point = braced ?? four ?? hex;
    if (point !== undefined) return String.fromCodePoint(Math.min(parseInt(point, 16), 0x10ffff));
    if (octal !== undefined) return String.fromCodePoint(parseInt(octal, 8));
    return /^[\r\n\u2028\u2029]/.test(other) ? "" : other;
  });
}

/**
 * Allow-list (L23): in a test file the words `skip`, `only` and `todo` may appear in code only in the allowed forms
 * (A, the `const` behind A, C). Every other use, and every string literal that is exactly one of the words, is a
 * finding unless its whole trimmed line is a reviewed exception. Words inside comments and longer strings are ignored.
 */
export function findWeakened(src: string, exceptions: readonly string[] = []): Weakened[] {
  const code = blank(src);
  const runners = runnerNames(code);
  const scan: Scan = { allowed: new Set(), problems: [] };
  testCallOptions(src, code, runners, scan);
  guardedContextSkips(src, code, contextNames(code, runners), scan);
  const lines = src.split("\n");
  const excepted = (at: number): boolean => exceptions.includes((lines[lineOf(src, at) - 1] ?? "").trim());
  const out = new Map<number, string>();
  for (const p of scan.problems) if (!excepted(p.offset)) out.set(p.offset, p.reason);
  for (const m of code.matchAll(/(?<![\w$])(skip|only|todo)(?![\w$])/g)) {
    const at = m.index ?? 0;
    if (!scan.allowed.has(at) && !excepted(at) && !out.has(at)) out.set(at, `${m[1]} outside an allowed form`);
  }
  for (const m of src.matchAll(/(["'`])\s*(skip|only|todo)\s*\1/g)) {
    const at = (m.index ?? 0) + (m[0] as string).indexOf(m[2] as string);
    if (code[m.index ?? 0] !== m[1] || scan.allowed.has(at) || excepted(at) || out.has(at)) continue;
    out.set(at, `"${m[2]}" as a string`);
  }
  for (const w of disguised(src, code, runners)) if (!excepted(w.offset) && !out.has(w.offset)) out.set(w.offset, w.reason);
  return [...out].map(([offset, reason]) => ({ offset, reason })).sort((x, y) => x.offset - y.offset);
}

export function lineOf(src: string, offset: number): number {
  return src.slice(0, offset).split("\n").length;
}
