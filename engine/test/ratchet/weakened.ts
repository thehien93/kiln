// Finds weakened tests (docs/lessons/review-lessons.md G2, L14, L15) in whole-file text, so a reformatted,
// multi-line or aliased form is caught as well as the one-line form. Not a parser: comments and the contents
// of strings, templates and regex literals are blanked first (same length, so offsets map to lines), then the
// code is matched structurally. A finding errs on the side of flagging.

const REGEX_BEFORE = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);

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
    } else if (c === "/" && REGEX_BEFORE.has(prev) && !/(?:\+\+|--)\s*$/.test(src.slice(Math.max(0, i - 8), i))) {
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
    if (src[i] === "\\") i += 2;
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
  const m = /^([\s\S]+?)\s*&&\s*(["'`])_+\2$/.exec(v) ?? /^([\s\S]+?)\s*\?\s*(["'`])_+\2\s*:\s*(?:false|undefined)$/.exec(v);
  return m !== null && notConstant(m[1] as string);
}

/** A condition must read something: an identifier other than a literal keyword (so `true`, `!!1`, `(1)` fail). */
function notConstant(condition: string): boolean {
  return [...condition.matchAll(/[A-Za-z_$][\w$]*/g)].some((w) => !["true", "false", "null", "undefined", "NaN", "Infinity", "void", "typeof"].includes(w[0]));
}

const KEY = /^\s*(?:\[\s*(["'`])\s*(only|skip|todo)\s*\1\s*\]|(["'`])\s*(only|skip|todo)\s*\3|(only|skip|todo))\s*(:|$)/;
/** A bare identifier's value: its `const/let/var` initializer in the same file, else marked unresolved. */
function resolve(code: string, value: string, at: number): { text: string; at: number } {
  if (!/^[A-Za-z_$][\w$]*$/.test(value) || ["true", "false", "undefined"].includes(value)) return { text: value, at };
  const m = new RegExp(`\\b(?:const|let|var)\\s+${value.replace(/\$/g, "\\$")}\\s*=\\s*([^;\\n]+)`).exec(code);
  if (m === null) return { text: `<unresolved ${value}>`, at };
  return { text: (m[1] as string).trim(), at: (m.index ?? 0) + (m[0] as string).length - (m[1] as string).length };
}

/** A reason string made only of whitespace is no reason (checked on the source; `code` has blanked it). */
function blankReason(src: string, at: number, text: string): boolean {
  const s = src.slice(at, at + text.length + 2);
  return /(["'`])\s*\1\s*(?::\s*(?:false|undefined)\s*)?$/.test(s.trimEnd()) || /&&\s*(["'`])\s*\1/.test(s) || /\?\s*(["'`])\s*\1\s*:/.test(s);
}

const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "new", "in", "of", "else", "do"]);

/** Problems in an object literal at `open`: any `only`/`todo` key, and a `skip` that is not `<cond> && "reason"`. */
function optionProblems(src: string, code: string, open: number, runner: boolean): string[] {
  const out: string[] = [];
  for (const [a, b] of topLevel(code, open + 1, closeOf(code, open) - 1)) {
    // The key from the source (a quoted key is blanked in `code`); the value from `code`, which has the same offsets.
    const k = KEY.exec(src.slice(a, b));
    if (k === null) {
      if (runner && /^\s*(?:\.\.\.|\[)/.test(code.slice(a, b))) out.push("spread or computed key in test options");
      continue;
    }
    const key = (k[2] ?? k[4] ?? k[5]) as string;
    const raw = k[6] === ":" ? code.slice(a + k[0].length, b) : key;
    const r = resolve(code, raw.trim(), k[6] === ":" ? a + k[0].length + (raw.length - raw.trimStart().length) : a);
    const value = r.text;
    if (value === "false") continue;
    // Outside a test call, an options bag may have its own `skip` (a list, a count): flag only a plainly truthy value.
    if (!runner && !/^(?:true|(["'`])_*\1|\d+|!0|!!.+|<unresolved .+>)$/.test(value)) continue;
    if (key !== "skip") out.push(`${key} option`);
    else if (!conditionalWithReason(value) || blankReason(src, r.at, value)) out.push("skip without a condition and a reason");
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

export interface Weakened { offset: number; reason: string }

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

interface Binding { at: number; from: string | null; param: boolean }

/** Names bound to `skip`/`only`/`todo` by a destructuring pattern (`{ skip }`, `{ skip: s }`): its source object, or a parameter. */
function destructured(code: string): Map<string, Binding> {
  const out = new Map<string, Binding>();
  for (const m of code.matchAll(/\{([^{}]*)\}/g)) {
    const at = m.index ?? 0;
    const end = at + (m[0] as string).length;
    const from = /^\s*=\s*\(?\s*([A-Za-z_$][\w$]*)/.exec(code.slice(end))?.[1] ?? null;
    const param = /[(,]\s*$/.test(code.slice(Math.max(0, at - 40), at)) && /^\s*(?:[,)]|=\s*\{\s*\}\s*[,)])/.test(code.slice(end));
    for (const k of (m[1] as string).matchAll(/(?:^|,)\s*(only|skip|todo)\s*(?::\s*([A-Za-z_$][\w$]*))?\s*(?:=[^,]*)?(?=,|$)/g)) {
      out.set((k[2] ?? k[1]) as string, { at, from, param });
    }
  }
  return out;
}

function memberUses(src: string, code: string, runners: Set<string>, add: (at: number, why: string) => void): void {
  const contexts = contextNames(code, runners);
  // A bound skip/only/todo that is called is an unconditional modifier, whatever it came from. Taken from a test
  // context or function, or from a parameter pattern, handing it on (`setTimeout(skip)`) counts as well.
  for (const [name, b] of destructured(code)) {
    const esc = name.replace(/\$/g, "\\$");
    const rest = code.slice(b.at);
    const called = new RegExp(`(?<![\\w$.])${esc}\\s*(?:\\?\\.\\s*)?(?:\\(|\`)`).test(rest.slice(rest.indexOf("}") + 1));
    const passed = new RegExp(`[(,]\\s*${esc}\\s*[,)]`).test(rest.slice(rest.indexOf("}") + 1));
    const fromTest = b.param || (b.from !== null && (contexts.has(b.from) || runners.has(b.from)));
    if (called || (fromTest && passed)) add(b.at, `${name} destructured and then called or passed on`);
  }
  for (const m of code.matchAll(/(\?\.|\.)\s*(only|skip|todo)\b(\s*(\(|`))?/g)) {
    const at = m.index ?? 0;
    if (runners.has(objectBefore(code, at))) { add(at, `${m[2]} on a test function`); continue; }
    if (m[4] === undefined) {
      const after = code.slice(at + (m[0] as string).length);
      if (/^\s*(?:\?\.|\.)\s*(?:call|apply|bind)\b/.test(after)) add(at, `${m[2]} called indirectly`);
      else if (contexts.has(objectBefore(code, at))) add(at, `${m[2]} of a test context read without a direct call`);
      else if (/(?:[=:]|\breturn)\s*[\w$?.()]*$/.test(code.slice(Math.max(0, at - 80), at))) add(at, `${m[2]} taken as a value`);
      continue;
    }
    if (m[2] === "only" || m[4] === "`") { add(at, `${m[2]} call`); continue; }
    const open = at + (m[0] as string).length - 1;
    const empty = code.slice(open + 1, closeOf(code, open) - 1).trim() === "";
    if (empty || !guardedByIf(code, objectStart(code, at))) add(at, `${m[2]} call without an if condition and a reason`);
  }
  for (const m of code.matchAll(/\[\s*(["'`])_*\1\s*\]/g)) {
    const q = code.indexOf(m[1] as string, m.index ?? 0);
    const name = src.slice(q + 1, code.indexOf(m[1] as string, q + 1)).trim();
    const after = code.slice((m.index ?? 0) + (m[0] as string).length);
    if (["only", "skip", "todo"].includes(name) && /^\s*(?:\(|`)/.test(after)) add(m.index ?? 0, `computed ${name}`);
  }
  for (const m of code.matchAll(/\{([^{}]*)\}\s*=\s*\(?\s*([A-Za-z_$][\w$]*)/g)) {
    if (runners.has(m[2] as string) && /\b(?:only|skip|todo)\b/.test(m[1] as string)) add(m.index ?? 0, "modifier destructured from a test function");
  }
}

function callOptions(src: string, code: string, runners: Set<string>, add: (at: number, why: string) => void): void {
  const objects = new Set([...code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g)].map((m) => m[1] as string));
  for (const m of code.matchAll(/([\w$)\]])\s*(?:\?\.\s*)?\(/g)) {
    const open = (m.index ?? 0) + (m[0] as string).length - 1;
    const word = /([A-Za-z_$][\w$]*)\s*$/.exec(code.slice(0, (m.index ?? 0) + 1))?.[1] ?? "";
    if (KEYWORDS.has(word)) continue;
    const close = closeOf(code, open);
    if (/^\s*(?:\{|=>)/.test(code.slice(close)) || /\bfunction\s*\*?\s*[\w$]*\s*$/.test(code.slice(Math.max(0, open - 60), open))) continue;
    const callee = objectBefore(code, (m.index ?? 0) + 1).split(/[.\s]/).pop() ?? "";
    const runner = runners.has(word) || runners.has(callee);
    const args = topLevel(code, open + 1, close - 1);
    for (const [a, b] of args) {
      const arg = code.slice(a, b).trim();
      if (arg.startsWith("{")) {
        const brace = code.indexOf("{", a);
        for (const why of optionProblems(src, code, brace, runner)) add(brace, why);
      } else if (runner && objects.has(arg)) add(a, "test options not given as an inline object");
    }
    if (runner && args.length >= 3 && !code.slice((args[1] as [number, number])[0], (args[1] as [number, number])[1]).trim().startsWith("{")) {
      add((args[1] as [number, number])[0], "test options not given as an inline object");
    }
  }
}

export function findWeakened(src: string): Weakened[] {
  const code = blank(src);
  const runners = runnerNames(code);
  const seen = new Set<string>();
  const out: Weakened[] = [];
  const add = (offset: number, reason: string): void => {
    if (!seen.has(`${offset}:${reason}`)) { seen.add(`${offset}:${reason}`); out.push({ offset, reason }); }
  };
  memberUses(src, code, runners, add);
  callOptions(src, code, runners, add);
  return out.sort((x, y) => x.offset - y.offset);
}

export function lineOf(src: string, offset: number): number {
  return src.slice(0, offset).split("\n").length;
}
