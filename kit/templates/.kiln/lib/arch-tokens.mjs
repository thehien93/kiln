// A linear tokenizer for JS and TS, used by the arch check (arch-imports.mjs). One pass over the text, no regular
// expression with a repetition, no copy of the text per token: the time is proportional to the size of the input.
// Anything it cannot lex is reported in `problems`, never skipped (L27, L28): an unterminated string or comment, a
// backslash outside a string or regex, and a regex literal it had to guess at.
// Token kinds: id (name, esc), p (punctuation), s (string, raw text, q = quote), tpl (template with ${}), re, n, line.

export const REGEX_AFTER_KEYWORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const isIdStart = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "$" || c > "\x7f";
const isDigit = (c) => c >= "0" && c <= "9";
const isIdPart = (c) => isIdStart(c) || isDigit(c);

/** Tokens, comment bodies and problems of one JS or TS source text. */
export function tokenize(text) {
  const tokens = [];
  const comments = [];
  const problems = [];
  const open = []; // for each `${` still open: the depth of `{` inside it
  const tplTokens = []; // the template token that each open `${` belongs to
  const n = text.length;
  let i = 0;
  let line = 1;
  const push = (t, v, extra) => tokens.push({ t, v, line, ...extra });

  const scanTemplate = (tok) => {
    // text of a template from i to the closing backtick or the next ${; returns true when it ended at a backtick
    for (; i < n; i++) {
      const c = text[i];
      if (c === "\\") {
        if (text[i + 1] === "\n") line++;
        i++;
      } else if (c === "\n") line++;
      else if (c === "`") {
        i++;
        return true;
      } else if (c === "$" && text[i + 1] === "{") {
        tok.t = "tpl";
        open.push(0);
        tplTokens.push(tok);
        i += 2;
        return false;
      }
    }
    problems.push(`line ${line}: an unterminated template literal`);
    return true;
  };

  const scanString = (q) => {
    const start = i;
    i++;
    while (i < n) {
      const c = text[i];
      if (c === "\\") {
        if (text[i + 1] === "\n") line++;
        i += 2;
      } else if (c === q) {
        i++;
        push("s", text.slice(start + 1, i - 1), { q });
        return;
      } else if (c === "\n") break;
      else i++;
    }
    problems.push(`line ${line}: an unterminated string (a regex literal or JSX text can look like one)`);
  };

  const regexAllowed = () => {
    const last = tokens[tokens.length - 1];
    if (last === undefined) return true;
    if (last.t === "p") {
      const before = tokens[tokens.length - 2];
      const postfix = (last.v === "+" || last.v === "-") && before?.t === "p" && before.v === last.v; // i++ / y
      return !postfix && ![")", "]", "}"].includes(last.v);
    }
    return last.t === "id" && REGEX_AFTER_KEYWORD.has(last.v);
  };

  const scanRegex = () => {
    let j = i + 1;
    let inClass = false;
    for (; j < n; j++) {
      const c = text[j];
      if (c === "\n") return false;
      if (c === "\\") j++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
    if (j >= n) return false;
    j++;
    while (j < n && isIdPart(text[j])) j++;
    push("re", text.slice(i, j));
    i = j;
    return true;
  };

  const scanIdent = () => {
    const start = i;
    let esc = false;
    while (i < n) {
      const c = text[i];
      if (isIdPart(c)) i++;
      else if (c === "\\" && text[i + 1] === "u") {
        esc = true;
        i += 2;
        if (text[i] === "{") while (i < n && text[i] !== "}") i++;
        else i += 4;
        i++;
      } else break;
    }
    if (i === start) i++;
    push("id", text.slice(start, i), { esc });
  };

  if (text.startsWith("#!")) while (i < n && text[i] !== "\n") i++;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v" || c === "\ufeff" || c === "\u00a0") i++;
    else if (c === "/" && d === "/") {
      const start = i + 2;
      while (i < n && text[i] !== "\n") i++;
      comments.push({ body: text.slice(start, i), line });
    } else if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end;
      comments.push({ body: text.slice(i + 2, stop), line });
      if (end === -1) problems.push(`line ${line}: an unterminated comment`);
      for (let k = i; k < stop; k++) if (text[k] === "\n") line++;
      i = end === -1 ? n : end + 2;
    } else if (c === '"' || c === "'") scanString(c);
    else if (c === "`") {
      const startLine = line;
      const tok = { t: "s", v: "", line: startLine, q: "`" };
      const start = i + 1;
      i++;
      const ended = scanTemplate(tok);
      tok.v = text.slice(start, ended ? i - 1 : i - 2);
      tokens.push(tok);
    } else if (c === "}" && open.length > 0 && open[open.length - 1] === 0) {
      open.pop();
      const tok = tplTokens.pop();
      i++;
      scanTemplate(tok);
    } else if (c === "/" && regexAllowed() && scanRegex()) continue;
    else if (isIdStart(c) || c === "\\") {
      if (c === "\\" && d !== "u") {
        problems.push(`line ${line}: a backslash outside a string, comment or regex`);
        i++;
      } else scanIdent();
    } else if (isDigit(c)) {
      const start = i;
      while (i < n && (isIdPart(text[i]) || text[i] === ".")) i++;
      push("n", text.slice(start, i));
    } else {
      if (c === "{" && open.length > 0) open[open.length - 1]++;
      if (c === "}" && open.length > 0) open[open.length - 1]--;
      if (c === "?" && d === "." && !isDigit(text[i + 2] ?? "")) {
        push("p", "?.");
        i += 2;
      } else {
        push("p", c);
        i++;
      }
    }
  }
  if (open.length > 0) problems.push("an unterminated ${ in a template literal");
  return { tokens, comments, problems };
}
