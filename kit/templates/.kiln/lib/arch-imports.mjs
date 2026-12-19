// Finds the import edges of one source file for the V2 arch rules. It is a gate, so it fails closed (L23, L28):
// it lists the loader forms that are allowed and treats every other use of a module loader as UNCHECKED.
// - JS and TS are read with a linear tokenizer (arch-tokens.mjs); PHP with arch-php.mjs. No regular expression runs
//   over the whole text, so no input makes the time grow faster than its size.
// - Allowed: `import ... from "x"`, `export ... from "x"`, `import "x"`, `import("x")`, `require("x")` with ONE static
//   literal, `import a = require("x")`, and `import.meta.url|dirname|filename|env`. Everything else that names a loader
//   (`require`, `createRequire`, `eval`, `Function(`, `importScripts`, `import.meta.<other>`, a dynamic `import(`, a computed
//   member of `globalThis`, `module`, `process`, ...), a string equal to a loader name, an identifier written with an
//   escape (`r\u0065quire`) and any text it cannot lex makes the file unchecked. The word `require` in a comment is fine.
// - Specifiers found inside comments are reported too, so a commented-out import still counts (an over-approximation).
// - Specifiers are decoded (\u, \x, line continuation) and lose their `?query` and `#hash` before they are matched.
// Node built-ins only. It reads text and never runs it.

import { analyzePhp } from "./arch-php.mjs";
import { REGEX_AFTER_KEYWORD, SPAN_WORDS, tokenize } from "./arch-tokens.mjs";

export function decodeJsString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const d = raw[i + 1];
    if (d === "u" && raw[i + 2] === "{") {
      const end = raw.indexOf("}", i + 3);
      const code = end === -1 ? NaN : parseInt(raw.slice(i + 3, end), 16);
      out += Number.isNaN(code) || code > 0x10ffff ? "\ufffd" : String.fromCodePoint(code);
      i = end === -1 ? raw.length : end;
    } else if (d === "u" && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
    } else if (d === "x" && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 4), 16));
      i += 3;
    } else if (d === "\r" && raw[i + 2] === "\n") i += 2;
    else if (d === "\n") i += 1;
    else if (d !== undefined) {
      out += { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" }[d] ?? d;
      i += 1;
    }
  }
  return out;
}

/** `?query` and `#hash` are not part of the module; a leading `#` is a subpath import and stays. */
export function cleanSpecifier(raw) {
  const decoded = decodeJsString(raw);
  const cut = decoded.slice(1).search(/[?#]/);
  return cut === -1 ? decoded : decoded.slice(0, cut + 1);
}

export const META_ALLOWED = new Set(["url", "dirname", "filename", "env"]);
export const LOADER_IDS = new Set(["createRequire", "eval", "importScripts", "getBuiltinModule", "_load", "mainModule", "dlopen"]);
export const LOADER_STRINGS = new Set(["require", "createRequire", "eval", "importScripts", "getBuiltinModule", "_load", "mainModule", "binding", "dlopen", "Function", "constructor"]);
export const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self", "process", "module", "Reflect", "exports"]);

const isP = (t, v) => t !== undefined && t.t === "p" && t.v === v;
const isStr = (t) => t !== undefined && (t.t === "s" || t.t === "tpl");
const isStatic = (t) => t !== undefined && t.t === "s" && t.q !== undefined;

const LOADER_WORDS = new Set([...SPAN_WORDS, ...LOADER_STRINGS]);
const REFLECT_READS = new Set(["get", "apply", "construct", "getOwnPropertyDescriptor"]);
const SENTENCE = new Set([..."\u002c;:?!"]);
const CODE_KEYWORDS = new Set([...REGEX_AFTER_KEYWORD, "await", "yield", "export", "import", "of", "as"]);

/**
 * `span` is true for text that was read out of a string, comment, regex or template: the same rules apply, except that a bare
 * word in what looks like prose (`this will require a restart`) is left alone unless code context shows (a punctuation mark
 * next to it), an `import` or `export` statement is only refused when it is cut off at the end (`import x from `), and an
 * identifier written with an escape is refused only when it spells a loader name.
 */
function analyzeTokens(tokens, edges, unchecked, span = false, base = 1, jsx = false) {
  const edge = (tok) => edges.push({ specifier: cleanSpecifier(tok.v), line: tok.line + base - 1 });
  const bad = (tok, why) => unchecked.push(`line ${tok.line + base - 1}: ${why}`);
  // A bare loader word in a span is prose only when it sits between plain words: a misread quote can split `f["constructor"]`
  // into pieces, so a neighbour that is punctuation (other than `, ; : ? !`), a string or a keyword means code.
  const word = (t) => t === undefined || t.t === "n" || (t.t === "id" && !CODE_KEYWORDS.has(t.v));
  const codeLike = (k) => !(word(tokens[k - 1]) && (word(tokens[k + 1]) || (tokens[k + 1]?.t === "p" && SENTENCE.has(tokens[k + 1].v))));

  const parseFrom = (k, keyword) => {
    let depth = 0;
    for (let j = k + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.t === "p" && (t.v === "{" || t.v === "(")) depth++;
      else if (t.t === "p" && (t.v === "}" || t.v === ")")) depth--;
      else if (t.t === "p" && t.v === ";" && depth <= 0) return keyword === "import" && !span ? bad(tokens[k], "an import statement the check cannot parse") : undefined;
      else if (depth <= 0 && t.t === "p" && t.v === "=" && keyword === "import") return undefined; // import a = require("x")
      else if (t.t === "id" && (t.v === "import" || t.v === "export") && !isP(tokens[j - 1], ".")) break; // the next statement: each token is read by one scan only, so the time stays linear
      else if (depth <= 0 && t.t === "id" && t.v === "from" && tokens[j + 1]?.t === "s") {
        return isStatic(tokens[j + 1]) ? edge(tokens[j + 1]) : bad(tokens[j + 1], "an import source the check cannot read");
      } else if (depth <= 0 && t.t === "id" && t.v === "from" && tokens[j + 1]?.t === "tpl") return bad(tokens[j + 1], "an import source built from a template");
    }
    if (span) return tokens[tokens.length - 1]?.v === "from" ? bad(tokens[k], `${keyword} ... from at the end of the text, the source follows it`) : undefined;
    return keyword === "import" ? bad(tokens[k], "an import statement the check cannot parse") : undefined;
  };

  const importWord = (k) => {
    const next = tokens[k + 1];
    if (isP(tokens[k - 1], ".") || isP(tokens[k - 1], "?.")) return bad(tokens[k], "a member named import");
    if (isP(next, "(")) {
      return isStatic(tokens[k + 2]) && isP(tokens[k + 3], ")") ? edge(tokens[k + 2]) : bad(tokens[k], "a dynamic import(...) that is not one static string");
    }
    if (isP(next, ".")) {
      const ok = tokens[k + 2]?.v === "meta" && isP(tokens[k + 3], ".") && META_ALLOWED.has(tokens[k + 4]?.v);
      return ok ? undefined : bad(tokens[k], "import.meta used other than url, dirname, filename or env");
    }
    if (isStatic(next)) return edge(next);
    return parseFrom(k, "import");
  };

  // `.constructor` reaches `Function` from any value (`f.constructor("code")()`), so it is unchecked on any receiver, as a
  // member, a destructured name or a key. Allowed: `.constructor.name`, `.constructor` directly followed by `==`, `===`, `!=` or
  // `!==` (it cannot be called there), and a class `constructor(`.
  const constructorWord = (k, member) => {
    const compared = (isP(tokens[k + 1], "=") && isP(tokens[k + 2], "=")) || (isP(tokens[k + 1], "!") && isP(tokens[k + 2], "="));
    const harmless = member && ((isP(tokens[k + 1], ".") && tokens[k + 2]?.v === "name") || compared); // `.constructor.name`, `o.constructor === Object`
    if (member ? !harmless : !isP(tokens[k + 1], "(")) bad(tokens[k], "constructor used other than .constructor.name or a class constructor(");
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.t === "s") {
      if (LOADER_STRINGS.has(decodeJsString(t.v))) bad(t, "a string that names a module loader");
      continue;
    }
    if (t.t !== "id") continue;
    if (t.esc) {
      if (!span || LOADER_WORDS.has(decodeJsString(t.v))) bad(t, "an identifier written with an escape (\\u)");
      continue;
    }
    const member = isP(tokens[k - 1], ".") || isP(tokens[k - 1], "?.");
    // A loader name between or next to strings is a string key whose quotes were paired differently (`m["binding"]` after a stray `"`).
    if (jsx && LOADER_STRINGS.has(t.v) && (isStr(tokens[k - 1]) || isStr(tokens[k + 1]))) bad(t, `the word ${t.v} next to a string: a string key that a stray quote cut apart`);
    else if (t.v === "import") importWord(k);
    else if (t.v === "export") parseFrom(k, "export");
    else if (t.v === "require") {
      if (!member && isP(tokens[k + 1], "(") && isStatic(tokens[k + 2]) && isP(tokens[k + 3], ")")) edge(tokens[k + 2]);
      else if (!span || isP(tokens[k + 1], "(") || codeLike(k)) bad(t, "require used other than require(\"literal\")");
    } else if (LOADER_IDS.has(t.v)) {
      if (!span || codeLike(k)) bad(t, `a loader the check cannot follow (${t.v})`);
    }
    else if (t.v === "Function" && (isP(tokens[k + 1], "(") || tokens[k - 1]?.v === "new")) bad(t, "the Function constructor");
    else if (t.v === "binding" && member && tokens[k - 2]?.v === "process") bad(t, "process.binding");
    else if (GLOBAL_OBJECTS.has(t.v) && (isP(tokens[k + 1], "[") || (isP(tokens[k + 1], "?.") && isP(tokens[k + 2], "[")))) bad(t, `computed access on ${t.v}`);
    else if (t.v === "Reflect" && !member && isP(tokens[k + 1], ".") && REFLECT_READS.has(tokens[k + 2]?.v)) bad(t, `Reflect.${tokens[k + 2].v} can read a loader by a built name`);
    else if (t.v === "constructor" && (!span || member || (codeLike(k) && !isP(tokens[k + 1], "(")))) constructorWord(k, member);
  }
}

/**
 * Files that can hold JSX: .jsx and .tsx by name, and .js because Babel presets, Next.js and create-react-app read JSX in it.
 * Not .ts, .mts, .cts (`<T>x` is a type assertion there, so JSX is a syntax error) and not .mjs or .cjs (no common toolchain
 * reads JSX in them without an explicit loader setting; a project that does names them in `exclude` or renames them).
 */
export const JSX_FILE = /\.(jsx|tsx|js)$/i;

/** How many levels of string-in-comment-in-regex are read as code again; text nested deeper is unchecked. */
export const MAX_SPAN_DEPTH = 6;
const MAX_REASONS = 20;

const NO_IDENTITY = new Set([..."bfnrtvxu0123456789\\"]); // an escape of these characters means something else, so it is no spelling of them
const HEXD = /^[0-9a-fA-F]$/;
const lineTerminatorLen = (t, i) => (t[i] === "\r" && t[i + 1] === "\n" ? 2 : t[i] === "\n" || t[i] === "\r" || t[i] === "\u2028" || t[i] === "\u2029" ? 1 : 0);

/** Length of one spelling of `ch` at `i` (the character itself or any escape of it), or 0. */
function spellingLen(t, i, ch) {
  if (t[i] === ch) return 1;
  if (t[i] !== "\\") return 0;
  const code = ch.charCodeAt(0);
  const d = t[i + 1];
  if (d === "x") return HEXD.test(t[i + 2] ?? "-") && HEXD.test(t[i + 3] ?? "-") && parseInt(t.slice(i + 2, i + 4), 16) === code ? 4 : 0;
  if (d === "u" && t[i + 2] !== "{") return /^[0-9a-fA-F]{4}$/.test(t.slice(i + 2, i + 6)) && parseInt(t.slice(i + 2, i + 6), 16) === code ? 6 : 0;
  if (d === "u") {
    let j = i + 3;
    while (t[j] === "0") j++;
    const from = j;
    while (j - from < 7 && HEXD.test(t[j] ?? "-")) j++;
    return t[j] === "}" && j > from && parseInt(t.slice(from, j), 16) === code ? j - i + 1 : 0;
  }
  if (d >= "0" && d <= "7") {
    const m = /^[0-7]{1,3}/.exec(t.slice(i + 1, i + 4))[0];
    const digits = d <= "3" ? m : m.slice(0, 2);
    return parseInt(digits, 8) === code ? digits.length + 1 : 0;
  }
  return d === ch && !NO_IDENTITY.has(ch) ? 2 : 0;
}

/**
 * The loader words (`LOADER_WORDS`, the one list) that appear in `text` at some position written with at least one escape (F1 of
 * the review of PR #89): each character of the word may be itself or any escape spelling of it (\xHH, \uHHHH, \u{0*H}, octal, an
 * identity escape where JavaScript has one), with any number of line continuations (LF, CR, CRLF, U+2028, U+2029) between
 * characters. It runs on the RAW text and judges each occurrence alone, at every position and whatever the backslashes in front
 * of it (`"\\x72equire"` counts too: the fail-closed direction), so nothing else in the file can change the answer.
 */
export function spelledWords(text) {
  if (!text.includes("\\")) return [];
  const found = new Set();
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "\\" && !FIRST_CHARS.has(text[i])) continue;
    for (const w of LOADER_WORDS) {
      if (found.has(w) || (text[i] !== "\\" && text[i] !== w[0])) continue;
      const end = matchSpelled(text, i, w);
      if (end !== -1 && text.slice(i, end) !== w) found.add(w);
    }
  }
  return [...found];
}

/** The end of the spelling of `w` that starts at `i`, or -1. */
function matchSpelled(text, i, w) {
  let pos = i;
  for (let k = 0; k < w.length; k++) {
    if (k > 0) for (let n = lineTerminatorLen(text, pos + 1); text[pos] === "\\" && n > 0; n = lineTerminatorLen(text, pos + 1)) pos += 1 + n;
    const len = spellingLen(text, pos, w[k]);
    if (len === 0) return -1;
    pos += len;
  }
  return pos;
}
const FIRST_CHARS = new Set([...LOADER_WORDS].map((w) => w[0]));

/**
 * B1 of the review of PR #89. In a file that can hold JSX, `don't`, `http://x` and `a </b>'/.test(x)` are read as strings,
 * comments or regexes although they are text, so code after them can hide. Whatever the reading, hidden code is inside SOME
 * opaque span of it, so EVERY span (string, comment, regex, template text) is read as code again with the same rules, then
 * its own spans, down to MAX_SPAN_DEPTH. Each level covers each character once, so the time is linear. No word list decides
 * whether a span is looked at (L62). The tokenizer never gives up here (`recover`), because everything it skipped is a span
 * or is read as code.
 */
function readJsx(text, depth, base, out) {
  const { tokens, opaque } = tokenize(text, { recover: true });
  const found = [];
  const why = [];
  analyzeTokens(tokens, found, why, depth > 0, base, true);
  out.edges.push(...found);
  const note = depth > 0 ? ` (read inside a string, comment, regex or template, in a file that can hold JSX)` : "";
  for (const w of why) if (out.unchecked.length < MAX_REASONS) out.unchecked.push(w + note);
  if (opaque.some((o) => o.end > o.start) && depth >= MAX_SPAN_DEPTH) {
    out.unchecked.push(`strings, comments or regexes nested more than ${MAX_SPAN_DEPTH} levels deep in a file that can hold JSX`);
    return;
  }
  for (const o of opaque) if (o.end > o.start) readJsx(text.slice(o.start, o.end), depth + 1, base + o.line - 1, out);
}

function analyzeScript(path, text) {
  if (JSX_FILE.test(path)) {
    const out = { edges: [], unchecked: [] };
    for (const w of spelledWords(text)) out.unchecked.push(`an escape spells ${w}, in a file that can hold JSX (the text is not trusted to be a string or code)`);
    readJsx(text, 0, 1, out);
    return out;
  }
  const { tokens, opaque, problems } = tokenize(text);
  const edges = [];
  const unchecked = problems.map((p) => `cannot read the file: ${p}`);
  analyzeTokens(tokens, edges, unchecked);
  for (const o of opaque) {
    if (o.kind !== "comment") continue;
    const found = [];
    analyzeTokens(tokenize(text.slice(o.start, o.end), { recover: true }).tokens, found, [], true, o.line);
    edges.push(...found);
  }
  return { edges, unchecked };
}

/** `{edges: [{specifier, line}], unchecked: [reason]}` for one source file. Edges are de-duplicated. */
export function analyzeSource(path, text) {
  const { edges, unchecked } = /\.php$/i.test(path) ? analyzePhp(text) : analyzeScript(path, text);
  const seen = new Set();
  const unique = edges.filter((e) => !seen.has(`${e.specifier}@${e.line}`) && seen.add(`${e.specifier}@${e.line}`));
  return { edges: unique, unchecked };
}
