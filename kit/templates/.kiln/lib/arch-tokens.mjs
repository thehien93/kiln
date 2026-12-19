// A linear tokenizer for JS and TS, used by the arch check (arch-imports.mjs). One pass over the text, no regular
// expression with a repetition over the whole text, no copy of the text per token: the time is proportional to the size.
// It refuses what it cannot decide (L27, L28, L66): every problem it reports makes the file UNCHECKED, so nothing is
// skipped silently. It reports:
// - a character outside the known set (JS whitespace and line terminators, \p{ID_Start} / \p{ID_Continue} names, and
//   the punctuation below); a character it does not know is never part of a name;
// - an unterminated string, comment or template, and a backslash that does not start a \u escape;
// - a slash that is a regex in one reading and a division in the other, unless both readings give the same code
//   (see `ambiguousSlash`);
// - `<!--` and a line-start `-->` (HTML-like comments in scripts).
// Token kinds: id (name, esc), p (punctuation), s (string, raw text, q = quote), tpl (template with ${}), re, n.
// `opaque` lists the spans that are not code (comment, string, regex, template text), so a caller can look inside.

/** After these a slash starts a regex (reserved words, so they can not be names); after `.` or `?.` they are names. */
export const REGEX_AFTER_KEYWORD = new Set(["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else", "default", "extends"]);
/** Words that can be a name in sloppy code (`of / 2`) or a keyword (`of /x/`): the slash is ambiguous. */
export const SOFT_KEYWORDS = new Set(["of", "yield", "await"]);
/** Words whose `( ... )` header is followed by a statement, so a slash after its `)` is a regex; after any other `)` it is a division. */
export const CONTROL_HEADS = new Set(["if", "while", "for", "with"]);
/** Punctuation after which a slash can be a division (`i++ / 2`, `a > /x/`, `{} / 2`, JSX `</div>`) or a regex. `!` is ambiguous after a value only (`x! / 2`, TypeScript). */
export const AMBIGUOUS_BEFORE = new Set(["}", ">", "<"]);
/** Words that make the span between two ambiguous slashes unsafe: the two readings could see a loader there. */
export const SPAN_WORDS = ["import", "export", "require", "eval", "Function", "constructor", "binding", "createRequire", "importScripts", "getBuiltinModule", "_load", "mainModule", "dlopen"];

const PUNCT = new Set([..."{}()[];,<>=!+-*/%&|^~?:.@#"]);
const WHITESPACE = new Set(["\t", "\v", "\f", " ", "\u00a0", "\ufeff"]);
const ID_START = /^[\p{ID_Start}]$/u;
const ID_PART = /^[\p{ID_Continue}\u200c\u200d]$/u;
const ZS = /^\p{Zs}$/u;

export const isLineTerminator = (c) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
const isDigit = (c) => c >= "0" && c <= "9";
const isAsciiIdPart = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || isDigit(c) || c === "_" || c === "$";

/** Length in UTF-16 units of the identifier-start or identifier-part code point at `i`, or 0. */
function nameCharAt(text, i, part) {
  const c = text[i];
  if (c === undefined) return 0;
  if (c < "\x80") return isAsciiIdPart(c) && (part || !isDigit(c)) ? 1 : 0;
  const ch = String.fromCodePoint(text.codePointAt(i));
  return (part ? ID_PART : ID_START).test(ch) ? ch.length : 0;
}

/** Length of a valid `\\uXXXX` or `\\u{X...}` escape at `i`, or 0. Anything else after `\\u` is not an escape and is never skipped as one. */
function unicodeEscapeLen(text, i) {
  if (text[i] !== "\\" || text[i + 1] !== "u") return 0;
  if (text[i + 2] === "{") {
    let j = i + 3;
    while (j < text.length && j - i < 14 && /[0-9a-fA-F]/.test(text[j])) j++;
    return j > i + 3 && text[j] === "}" ? j - i + 1 : 0;
  }
  return /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6)) ? 6 : 0;
}

/** Number of line terminators in `text` from `from` to `to`; CRLF counts once. */
function countLines(text, from, to) {
  let k = 0;
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (c === "\r") {
      if (text[i + 1] === "\n") i++;
      k++;
    } else if (c === "\n" || c === "\u2028" || c === "\u2029") k++;
  }
  return k;
}

/** True when the text between the ambiguous slash at `i` and the next slash on the line reads the same either way. */
function ambiguousSlash(text, i) {
  const n = text.length;
  let j = i + 1;
  for (; j < n; j++) {
    const c = text[j];
    if (isLineTerminator(c)) return "div"; // no closing slash: a regex would be unterminated, so it is a division
    if (c === "/") break;
    const code = c.charCodeAt(0);
    if ("'\"`{}[\\".includes(c) || (code < 0x20 && c !== "\t") || code > 0x7e) return null;
  }
  if (j >= n) return "div";
  const after = text[j + 1];
  if (after === "/" || after === "*") return null; // a comment starts in one reading only
  let k = j + 1;
  while (k < n && isAsciiIdPart(text[k])) k++; // regex flags in one reading, a name in the other
  const next = text[k];
  if (next !== undefined && (next === "\\" || next > "\x7e")) return null;
  const seen = text.slice(i + 1, k);
  return SPAN_WORDS.some((w) => seen.includes(w)) ? null : "div";
}

/**
 * Tokens, comment bodies, opaque spans and problems of one JS or TS source text.
 * `{ recover: true }` is for files that can hold JSX (B1 of the review of PR #89): there it reports no problem and reads on
 * instead (an unterminated string, comment or template is skipped as one character, an unknown character is skipped, a slash
 * that is hard to decide is a division), because the caller reads the inside of every opaque span as code again.
 */
export function tokenize(text, options = {}) {
  const first = tokenizeOnce(text, options.recover === true, true);
  return options.recover === true && first.templateFailed ? tokenizeOnce(text, true, false) : first;
}

function tokenizeOnce(text, recover, templates) {
  const tokens = [];
  const comments = [];
  const opaque = [];
  const problems = [];
  const parens = []; // for each `(` still open: does it close a control header (if, while, for, with)?
  const open = []; // for each `${` still open: the depth of `{` inside it
  const tplTokens = []; // the template token that each open `${` belongs to
  const n = text.length;
  let i = 0;
  let line = 1;
  let last; // the last token as the next slash sees it: a closed template counts as one value
  let before; // the token before `last`
  let lineStart = true;
  const mark = (tok) => {
    before = last;
    last = tok;
    lineStart = false;
  };
  const push = (t, v, extra) => {
    const tok = { t, v, line, ...extra };
    tokens.push(tok);
    mark(tok);
    return tok;
  };
  let templateFailed = false;
  const problem = (why) => {
    if (recover) templateFailed ||= why.includes("template");
    else problems.push(`line ${line}: ${why}`);
  };
  const span = (start, end, kind, startLine) => opaque.push({ start, end, kind, line: startLine });

  const scanTemplate = (tok) => {
    // text of a template from i to the closing backtick or the next ${; returns true when it ended at a backtick
    const start = i;
    const startLine = line;
    for (; i < n; i++) {
      const c = text[i];
      if (c === "\\") i++;
      else if (c === "`") {
        span(start, i, "template", startLine);
        line += countLines(text, start, i);
        i++;
        return true;
      } else if (c === "$" && text[i + 1] === "{") {
        span(start, i, "template", startLine);
        line += countLines(text, start, i);
        tok.t = "tpl";
        open.push(0);
        tplTokens.push(tok);
        i += 2;
        return false;
      }
    }
    line += countLines(text, start, n);
    problem("an unterminated template literal");
    return true;
  };

  const scanString = (q) => {
    const start = i;
    i++;
    while (i < n) {
      const c = text[i];
      if (c === "\\") i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      else if (c === q) {
        i++;
        span(start + 1, i - 1, "string", line);
        push("s", text.slice(start + 1, i - 1), { q });
        line += countLines(text, start, i);
        return;
      } else if (c === "\n" || c === "\r") break;
      else i++;
    }
    problem("an unterminated string (a regex literal or JSX text can look like one)");
    if (recover) i = start + 1; // the quote is a stray character: read what follows as code
  };

  const endsValue = (tok) => {
    if (tok === undefined) return false;
    if (tok.t === "p") return tok.v === ")" || tok.v === "]";
    return tok.t !== "id" || tok.esc || !REGEX_AFTER_KEYWORD.has(tok.v);
  };

  const slashKind = () => {
    if (last === undefined) return "regex";
    if (last.t === "p") {
      if (last.v === "]") return "div";
      if (last.v === ")") return last.ctl === undefined ? "ambiguous" : last.ctl ? "regex" : "div";
      if (AMBIGUOUS_BEFORE.has(last.v)) return "ambiguous";
      if (last.v === "!") return endsValue(before) ? "ambiguous" : "regex"; // `!/x/.test(s)` is a regex; `x! / 2` is not
      if ((last.v === "+" || last.v === "-") && before?.t === "p" && before.v === last.v) return "ambiguous"; // i++ / 2 or a + +/x/
      return "regex";
    }
    if (last.t !== "id") return "div";
    const member = before?.t === "p" && (before.v === "." || before.v === "?.");
    if (member || last.esc) return "div";
    if (REGEX_AFTER_KEYWORD.has(last.v)) return "regex";
    return SOFT_KEYWORDS.has(last.v) ? "ambiguous" : "div";
  };

  const scanRegex = () => {
    let j = i + 1;
    let inClass = false;
    for (; j < n; j++) {
      const c = text[j];
      if (isLineTerminator(c)) return false;
      if (c === "\\") {
        j++;
        if (j < n && isLineTerminator(text[j])) return false;
      } else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
    if (j >= n) return false;
    span(i + 1, j, "regex", line);
    j++;
    while (j < n) {
      const w = nameCharAt(text, j, true);
      if (w === 0) break;
      j += w;
    }
    push("re", text.slice(i, j));
    i = j;
    return true;
  };

  const scanIdent = () => {
    const start = i;
    let esc = false;
    for (;;) {
      const w = nameCharAt(text, i, i > start);
      if (w > 0) i += w;
      else if (unicodeEscapeLen(text, i) > 0) {
        esc = true;
        i += unicodeEscapeLen(text, i);
      } else break;
    }
    push("id", text.slice(start, i), { esc });
  };

  const lineComment = () => {
    const start = i + 2;
    i = start;
    while (i < n && !isLineTerminator(text[i])) i++;
    comments.push({ body: text.slice(start, i), line });
    span(start, i, "comment", line);
  };

  let noBlockEnd = false; // once no `*/` is left in the text, a stray `/*` need not search for one again, so the time stays linear
  const blockComment = () => {
    const end = noBlockEnd ? -1 : text.indexOf("*/", i + 2);
    if (end === -1) noBlockEnd = true;
    const stop = end === -1 ? n : end;
    comments.push({ body: text.slice(i + 2, stop), line });
    span(i + 2, stop, "comment", line);
    if (end === -1 && recover) {
      comments.pop();
      opaque.pop();
      i += 2; // a stray `/*`: read what follows as code
      return;
    }
    if (end === -1) problem("an unterminated comment");
    const lines = countLines(text, i, stop);
    line += lines;
    if (lines > 0) lineStart = true;
    i = end === -1 ? n : end + 2;
  };

  if (text.startsWith("#!")) while (i < n && !isLineTerminator(text[i])) i++;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (isLineTerminator(c)) {
      line++;
      i += c === "\r" && d === "\n" ? 2 : 1;
      lineStart = true;
    } else if (WHITESPACE.has(c) || (c > "\x7f" && ZS.test(c))) i++;
    else if (c === "/" && d === "/") lineComment();
    else if (c === "/" && d === "*") blockComment();
    else if (c === '"' || c === "'") scanString(c);
    else if (c === "`" && !templates) i++;
    else if (c === "`") {
      const tok = { t: "s", v: "", line, q: "`" };
      const start = i + 1;
      i++;
      const ended = scanTemplate(tok);
      tok.v = text.slice(start, ended ? i - 1 : i - 2);
      tokens.push(tok);
      mark(ended ? tok : { t: "p", v: "${" }); // after `${` an expression starts, so a slash is a regex
    } else if (c === "}" && open.length > 0 && open[open.length - 1] === 0) {
      open.pop();
      const tok = tplTokens.pop();
      i++;
      mark(scanTemplate(tok) ? tok : { t: "p", v: "${" });
    } else if (c === "/") scanSlash();
    else if (nameCharAt(text, i, false) > 0 || unicodeEscapeLen(text, i) > 0) scanIdent();
    else if (isDigit(c)) {
      const start = i;
      while (i < n && (isAsciiIdPart(text[i]) || text[i] === ".")) i++;
      push("n", text.slice(start, i));
    } else if (PUNCT.has(c)) scanPunct(c, d);
    else {
      problem(`a character the check does not know (U+${text.codePointAt(i).toString(16).toUpperCase().padStart(4, "0")}) outside a string, comment or regex`);
      i += String.fromCodePoint(text.codePointAt(i)).length;
    }
  }
  if (open.length > 0) problem("an unterminated ${ in a template literal");
  return { tokens, comments, opaque, problems, templateFailed };

  function scanSlash() {
    let kind = slashKind();
    if (kind === "ambiguous") {
      kind = ambiguousSlash(text, i);
      if (kind === null) {
        problem("a slash that can be a regex or a division, and the two readings differ");
        kind = "div";
      }
    }
    if (kind === "regex" && scanRegex()) return;
    if (kind === "regex") problem("a regex literal that does not end on its line");
    push("p", "/");
    i++;
  }

  function scanPunct(c, d) {
    if (c === "{" && open.length > 0) open[open.length - 1]++;
    if (c === "}" && open.length > 0) open[open.length - 1]--;
    if (c === "<" && text.startsWith("!--", i + 1)) problem("an HTML-like comment (<!--), which hides the rest of the line in a script");
    if (c === "-" && d === "-" && text[i + 2] === ">" && lineStart) problem("an HTML-like comment (-->) at the start of a line");
    if (c === "=" && d === ">") {
      push("p", "=>"); // an arrow: a slash after it is always a regex
      i += 2;
    } else if (c === "?" && d === "." && !isDigit(text[i + 2] ?? "")) {
      push("p", "?.");
      i += 2;
    } else if (c === "(") {
      const member = before?.t === "p" && (before.v === "." || before.v === "?.");
      parens.push(last?.t === "id" && !last.esc && !member && (CONTROL_HEADS.has(last.v) || (last.v === "await" && before?.v === "for")));
      push("p", c);
      i++;
    } else if (c === ")") {
      push("p", c, { ctl: parens.pop() });
      i++;
    } else {
      push("p", c);
      i++;
    }
  }
}
