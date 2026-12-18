// A linear reader of PHP for the arch check (arch-imports.mjs). It tokenizes once and reads `use`, `namespace`,
// qualified names, class-name strings and `require`/`include`. Anything it cannot read makes the file UNCHECKED.
// Reported as edges: every `use` import (simple, comma, group, function, const), every qualified name in code
// (resolved against the current namespace and the `use` aliases, and also as written), every string that looks like a
// qualified class name, and every static `require`/`include` path. Not followed: a class built by a variable,
// `class_alias`, autoload callbacks, and a transitive re-export through another file.

const isNameStart = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_" || c === "\\" || c > "\x7f";
const isNamePart = (c) => isNameStart(c) || (c >= "0" && c <= "9");

const PHP_SPACE = new Set([" ", "\t", "\v", "\f"]); // PHP's own whitespace; a character above U+007F is a name character in PHP, as in isNameStart

/** Index after the quoted string that starts at `i` (a quote of kind `q`). A `{$ ... }` or `${ ... }` in a double-quoted or backtick string may hold quotes of its own. Linear: each character is visited once. */
function skipQuoted(text, i, q) {
  const n = text.length;
  i++;
  while (i < n && text[i] !== q) {
    if (text[i] === "\\") i++;
    else if (q !== "'" && (text[i] === "{" ? text[i + 1] === "$" : text[i] === "$" && text[i + 1] === "{")) i = skipInterpolation(text, text[i] === "{" ? i : i + 1);
    i++;
  }
  return i;
}

/** Index of the `}` that closes the interpolation whose `{` is at `i`. */
function skipInterpolation(text, i) {
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
    else if (c === "'" || c === '"' || c === "`") i = skipQuoted(text, i, c);
  }
  return i;
}

function tokenizePhp(text) {
  const tokens = [];
  const comments = [];
  const problems = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let php = false;
  while (i < n) {
    if (!php) {
      const open = text.indexOf("<?", i);
      const stop = open === -1 ? n : open;
      for (let k = i; k < stop; k++) if (text[k] === "\n") line++;
      if (open === -1) break;
      i = open + (text.startsWith("<?php", open) ? 5 : text.startsWith("<?=", open) ? 3 : 2);
      php = true;
      continue;
    }
    const c = text[i];
    const d = text[i + 1];
    if (c === "\n" || c === "\r") {
      line++;
      i += c === "\r" && d === "\n" ? 2 : 1;
    } else if (PHP_SPACE.has(c)) i++;
    else if (c === "?" && d === ">") {
      php = false;
      i += 2;
    } else if ((c === "/" && d === "/") || (c === "#" && d !== "[")) {
      const start = i;
      while (i < n && text[i] !== "\n" && text[i] !== "\r" && !(text[i] === "?" && text[i + 1] === ">")) i++;
      comments.push({ body: text.slice(start, i), line });
    } else if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) problems.push(`line ${line}: an unterminated comment`);
      comments.push({ body: text.slice(i, end === -1 ? n : end), line });
      for (let k = i; k < (end === -1 ? n : end); k++) if (text[k] === "\n" || (text[k] === "\r" && text[k + 1] !== "\n")) line++;
      i = end === -1 ? n : end + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      const start = i;
      i = skipQuoted(text, i, c);
      for (let k = start; k < Math.min(i, n); k++) if (text[k] === "\n" || (text[k] === "\r" && text[k + 1] !== "\n")) line++;
      if (c === "`") problems.push(`line ${line}: a backtick shell command, which runs code the check cannot read`);
      if (i >= n) problems.push(`line ${line}: an unterminated string`);
      tokens.push({ t: "s", v: text.slice(start + 1, i), q: c, line });
      i++;
    } else if (c === "<" && text.startsWith("<<<", i)) {
      problems.push(`line ${line}: a heredoc or nowdoc, which this reader does not lex`);
      i += 3;
    } else if (c === "$") {
      const start = i++;
      while (i < n && isNamePart(text[i])) i++;
      tokens.push({ t: "v", v: text.slice(start, i), line });
    } else if (isNameStart(c)) {
      const start = i;
      while (i < n && isNamePart(text[i])) i++;
      tokens.push({ t: "id", v: text.slice(start, i), line });
    } else {
      const two = text.slice(i, i + 2);
      const op = two === "->" || two === "::" || two === "?-" ? two : c;
      tokens.push({ t: "p", v: op === "?-" ? "?" : op, line });
      i += op === "?-" ? 1 : op.length;
    }
  }
  return { tokens, comments, problems };
}

export const PHP_LOADERS = ["require", "require_once", "include", "include_once"];
export const PHP_CODE_RUNNERS = ["eval", "create_function"];
const QUALIFIED = /^\\?[A-Za-z_][A-Za-z0-9_]*(?:\\[A-Za-z_][A-Za-z0-9_]*)+$/;
const lower = (t) => t?.v.toLowerCase();
const isP = (t, v) => t !== undefined && t.t === "p" && t.v === v;

export function analyzePhp(text) {
  const { tokens, comments, problems } = tokenizePhp(text);
  const edges = [];
  const unchecked = problems.map((p) => `cannot read the file: ${p}`);
  const aliases = new Map();
  let namespace = "";
  const edge = (specifier, line) => edges.push({ specifier: specifier.replace(/^\\/, ""), line });
  const bad = (tok, why) => unchecked.push(`line ${tok.line}: ${why}`);

  const resolve = (name, line) => {
    if (name.startsWith("\\")) return edge(name, line);
    edge(name, line);
    const first = name.split("\\")[0].toLowerCase();
    const aliased = aliases.get(first);
    if (aliased !== undefined && name.includes("\\")) edge(`${aliased}${name.slice(first.length)}`, line);
    if (namespace !== "" && name.includes("\\")) edge(`${namespace}\\${name}`, line);
  };

  /** Reads one `use` statement from index k (the `use` token). Returns the index after it, or -1. */
  const readUse = (k) => {
    let j = k + 1;
    if (["function", "const"].includes(lower(tokens[j]) ?? "")) j++;
    for (;;) {
      const name = tokens[j];
      if (name?.t !== "id") return -1;
      j++;
      if (name.v.endsWith("\\") && isP(tokens[j], "{")) {
        j++;
        while (!isP(tokens[j], "}")) {
          if (["function", "const"].includes(lower(tokens[j]) ?? "")) j++;
          const item = tokens[j];
          if (item?.t !== "id") return -1;
          const full = `${name.v}${item.v}`;
          edge(full, item.line);
          j++;
          if (lower(tokens[j]) === "as" && tokens[j + 1]?.t === "id") {
            aliases.set(tokens[j + 1].v.toLowerCase(), full.replace(/^\\/, ""));
            j += 2;
          }
          if (isP(tokens[j], ",")) j++;
          else if (!isP(tokens[j], "}")) return -1;
        }
        j++;
      } else {
        edge(name.v, name.line);
        let alias = name.v.split("\\").pop();
        if (lower(tokens[j]) === "as" && tokens[j + 1]?.t === "id") {
          alias = tokens[j + 1].v;
          j += 2;
        }
        aliases.set(alias.toLowerCase(), name.v.replace(/^\\/, ""));
      }
      if (isP(tokens[j], ",")) j++;
      else if (isP(tokens[j], ";")) return j + 1;
      else if (isP(tokens[j], "{")) return skipBlock(j); // a trait `use A, B { ... }` inside a class
      else return -1;
    }
  };

  const skipBlock = (j) => {
    let depth = 0;
    for (; j < tokens.length; j++) {
      if (isP(tokens[j], "{")) depth++;
      else if (isP(tokens[j], "}") && --depth === 0) return j + 1;
    }
    return -1;
  };

  for (let k = 0; k < tokens.length; ) {
    const t = tokens[k];
    const prev = tokens[k - 1];
    if (t.t === "s") {
      const value = t.q === "`" ? "" : t.v.replace(/\\\\/g, "\\").replace(/\\'/g, "'");
      if (QUALIFIED.test(value)) edge(value, t.line);
      k++;
    } else if (t.t !== "id") k++;
    else if (lower(t) === "namespace" && tokens[k + 1]?.t === "id" && !tokens[k + 1].v.startsWith("\\")) {
      namespace = tokens[k + 1].v;
      aliases.clear();
      k += 2;
    } else if (lower(t) === "use" && !isP(prev, "->") && !isP(prev, "::") && prev?.t !== "v") {
      if (isP(prev, ")") && isP(tokens[k + 1], "(")) k++; // function () use ($x)
      else {
        const next = readUse(k);
        if (next === -1) {
          bad(t, "a use statement the check cannot parse");
          k++;
        } else k = next;
      }
    } else if (PHP_LOADERS.includes(lower(t)) && !isP(prev, "->") && !isP(prev, "::")) {
      let j = k + 1;
      const paren = isP(tokens[j], "(");
      if (paren) j++;
      const path = tokens[j];
      const closes = paren ? isP(tokens[j + 1], ")") : true;
      const ends = isP(tokens[j + (paren ? 2 : 1)], ";");
      if (path?.t === "s" && path.q !== "`" && !path.v.includes("$") && closes && ends) edge(path.v, path.line);
      else bad(t, `${t.v} of something other than one static string path`);
      k++;
    } else if (PHP_CODE_RUNNERS.includes(lower(t)) && !isP(prev, "->") && !isP(prev, "::")) {
      bad(t, `${t.v} runs code the check cannot read`);
      k++;
    } else {
      if (t.v.includes("\\")) resolve(t.v, t.line);
      k++;
    }
  }
  for (const c of comments) for (const name of qualifiedNamesIn(c.body)) edge(name, c.line);
  return { edges, unchecked };
}

/** Qualified names (`A\B`, `\A\B`) inside a comment, found in one pass. A commented-out use of a class still counts. */
function qualifiedNamesIn(text) {
  const out = [];
  for (let i = 0; i < text.length; ) {
    if (!isNameStart(text[i])) {
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && isNamePart(text[i])) i++;
    const name = text.slice(start, i);
    if (name.replace(/^\\/, "").includes("\\")) out.push(name);
  }
  return out;
}
