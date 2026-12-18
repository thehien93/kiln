// Finds the import edges of one source file for the V2 arch rules. It is a gate, so it fails closed (L28):
// - A specifier counts when it is found in the raw text OR in the text with comments removed. A specifier that only
//   appears in a comment is therefore still reported: a strict over-approximation, by design (L27).
// - The only loader forms it accepts are `import ... from "x"`, `export ... from "x"`, `import "x"`, `import("x")` and
//   `require("x")` with ONE static string literal. Any other occurrence of `require`, `createRequire`, `import(`,
//   `eval`, `Function(`, `Reflect.apply`, `import.meta.resolve` and similar makes the file UNCHECKED (L23): the token is
//   enough, no binding is followed. The word `require` in a comment or string therefore also fails the file; reword it.
// - Specifiers are decoded (\u, \x, line continuation) and lose their `?query` and `#hash` before they are matched.
// Node built-ins only. It reads text and never runs it.

import { familyOf, lexLines } from "./source-lex.mjs";

const STR_CAP = "(?:\"(?<a>(?:[^\"\\\\\\n]|\\\\[\\s\\S])*)\"|'(?<b>(?:[^'\\\\\\n]|\\\\[\\s\\S])*)'|`(?<c>(?:[^`\\\\$]|\\\\[\\s\\S]|\\$(?!\\{))*)`)";
const STR_NC = "(?:\"(?:[^\"\\\\\\n]|\\\\[\\s\\S])*\"|'(?:[^'\\\\\\n]|\\\\[\\s\\S])*')";
const GAP = "(?:\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*|\\s)";
const PREAMBLE = `(?:${STR_NC}|${GAP}|[^'"\`;/]|\\/(?![*/]))*?`;

const STATIC_IMPORT = new RegExp(`(?<![\\w$.])(?:import|export)\\b${PREAMBLE}\\bfrom\\s*${STR_CAP}`, "g");
const SIDE_EFFECT_IMPORT = new RegExp(`(?<![\\w$.])import\\s*${STR_CAP}`, "g");
const CALL_FORM = new RegExp(`(?<![\\w$.])(?:require|import)\\s*\\(\\s*${STR_CAP}\\s*\\)`, "g");
const IMPORT_EQUALS = /(?<![\w$.])import\s+(?:type\s+)?[\w$]+\s*=/g;

const LOADER_TOKENS = [
  /(?<![\w$])require(?![\w$])/,
  /(?<![\w$])createRequire(?![\w$])/,
  /(?<![\w$])import\s*(?:\?\.\s*)?\(/,
  /(?<![\w$])import\s*\.\s*meta\s*\.\s*resolve/,
  /(?<![\w$])eval(?![\w$])/,
  /(?<![\w$])new\s+Function(?![\w$])/,
  /(?<![\w$.])Function\s*\(/,
  /(?<![\w$])Reflect\s*\.\s*apply(?![\w$])/,
  /(?<![\w$])_load(?![\w$])/,
  /(?<![\w$])mainModule(?![\w$])/,
];

export function decodeJsString(raw) {
  return raw.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\r?\n|([\s\S]))/g, (_m, brace, u, x, other) => {
    if (brace !== undefined) return String.fromCodePoint(parseInt(brace, 16));
    if (u !== undefined) return String.fromCharCode(parseInt(u, 16));
    if (x !== undefined) return String.fromCharCode(parseInt(x, 16));
    if (other === undefined) return "";
    return { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" }[other] ?? other;
  });
}

/** `?query` and `#hash` are not part of the module; a leading `#` is a subpath import and stays. */
export function cleanSpecifier(raw) {
  return decodeJsString(raw).replace(/(?<=.)[?#][\s\S]*$/, "");
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const groupText = (m) => m.groups.a ?? m.groups.b ?? m.groups.c ?? "";
const blank = (text, from, to) => text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, " ") + text.slice(to);

/** Matches of `re` in `text`: specifier edges plus the text with every match blanked out. */
function collect(text, re, edges) {
  let rest = text;
  for (const m of text.matchAll(re)) {
    edges.push({ specifier: cleanSpecifier(groupText(m)), line: lineOf(text, m.index) });
    rest = blank(rest, m.index, m.index + m[0].length);
  }
  return rest;
}

function analyzeScript(path, text) {
  const family = familyOf(path);
  const lexed = family === undefined ? undefined : lexLines(text, family);
  const noComments = lexed === undefined ? text : lexed.map((l) => l.strings).join("\n");
  const code = lexed === undefined ? text : lexed.map((l) => l.code).join("\n");
  const edges = [];
  const unchecked = [];
  // Every pass runs on both texts, so what a confused scanner hides from one the other still reports.
  let rawLeft = text;
  let cleanLeft = noComments;
  for (const re of [STATIC_IMPORT, CALL_FORM, SIDE_EFFECT_IMPORT]) {
    rawLeft = collect(rawLeft, re, edges);
    cleanLeft = collect(cleanLeft, re, edges);
  }
  const token = LOADER_TOKENS.find((re) => re.test(rawLeft.replace(IMPORT_EQUALS, " ")) || re.test(cleanLeft.replace(IMPORT_EQUALS, " ")));
  if (token !== undefined) unchecked.push(`a loader the check cannot follow (${token.source.replace(/\(\?<!\[\\w\$\.?\]\)/, "")})`);
  // `import` left over in code that no form above consumed is a construct this parser does not know (L28, L29).
  let codeLeft = code;
  for (const m of text.matchAll(STATIC_IMPORT)) codeLeft = blank(codeLeft, m.index, m.index + m[0].length);
  for (const m of text.matchAll(CALL_FORM)) codeLeft = blank(codeLeft, m.index, m.index + m[0].length);
  for (const m of text.matchAll(SIDE_EFFECT_IMPORT)) codeLeft = blank(codeLeft, m.index, m.index + m[0].length);
  codeLeft = codeLeft.replace(IMPORT_EQUALS, " ").replace(/(?<![\w$])import\s*\.\s*meta(?![\w$])/g, " ");
  if (/(?<![\w$.])import(?![\w$])/.test(codeLeft)) unchecked.push("an import statement the check cannot parse");
  return { edges, unchecked };
}

const NAME = "\\\\?[A-Za-z_][\\w]*(?:\\\\[A-Za-z_][\\w]*)*";
const ITEM = `(?:(?:function|const)\\s+)?${NAME}(?:\\s+as\\s+[A-Za-z_]\\w*)?`;
const PHP_USE_SIMPLE = new RegExp(`(?<![\\w$>:\\\\])use\\s+(?:(?:function|const)\\s+)?(?<list>${NAME}(?:\\s+as\\s+[A-Za-z_]\\w*)?(?:\\s*,\\s*${NAME}(?:\\s+as\\s+[A-Za-z_]\\w*)?)*)\\s*;`, "g");
const PHP_USE_GROUP = new RegExp(`(?<![\\w$>:\\\\])use\\s+(?:(?:function|const)\\s+)?(?<prefix>${NAME})\\\\\\{\\s*(?<items>${ITEM}(?:\\s*,\\s*${ITEM})*)\\s*,?\\s*\\}\\s*;`, "g");
const PHP_CLOSURE_USE = /\)\s*use\s*\(/g;
const PHP_REQUIRE = new RegExp(`(?<![\\w$>:\\\\])(?:require|include)(?:_once)?\\s*\\(?\\s*(?:${STR_CAP})\\s*\\)?\\s*;`, "gi");
const PHP_QUALIFIED = /(?<![\w$])\\?[A-Za-z_]\w*(?:\\[A-Za-z_]\w*)+/g;

function analyzePhp(path, text) {
  const lexed = lexLines(text, "php");
  const noComments = lexed.map((l) => l.strings).join("\n");
  const edges = [];
  const unchecked = [];
  const items = (list) => list.split(",").map((s) => s.trim().replace(/^(?:function|const)\s+/, "").replace(/\s+as\s+\w+$/, "").replace(/^\\/, ""));
  let rawLeft = text;
  let cleanLeft = noComments;
  for (const [isRaw, src] of [[true, text], [false, noComments]]) {
    let left = isRaw ? rawLeft : cleanLeft;
    for (const m of src.matchAll(PHP_USE_GROUP)) {
      const prefix = m.groups.prefix.replace(/^\\/, "");
      for (const item of items(m.groups.items)) edges.push({ specifier: `${prefix}\\${item.replace(/^\\/, "")}`, line: lineOf(src, m.index) });
      left = blank(left, m.index, m.index + m[0].length);
    }
    for (const m of src.matchAll(PHP_USE_SIMPLE)) {
      for (const item of items(m.groups.list)) edges.push({ specifier: item, line: lineOf(src, m.index) });
      left = blank(left, m.index, m.index + m[0].length);
    }
    for (const m of src.matchAll(PHP_REQUIRE)) {
      edges.push({ specifier: decodeJsString(groupText(m)), line: lineOf(src, m.index) });
      left = blank(left, m.index, m.index + m[0].length);
    }
    for (const m of src.matchAll(PHP_CLOSURE_USE)) left = blank(left, m.index + 1, m.index + m[0].length - 1);
    if (isRaw) rawLeft = left;
    else cleanLeft = left;
  }
  for (const m of noComments.matchAll(PHP_QUALIFIED)) edges.push({ specifier: m[0].replace(/^\\/, ""), line: lineOf(noComments, m.index) });
  for (const m of text.matchAll(PHP_QUALIFIED)) edges.push({ specifier: m[0].replace(/^\\/, ""), line: lineOf(text, m.index) });
  const stray = (t) => /(?<![\w$>:\\])use\b(?!\s*\()/.test(t.replace(/\b(?:case|enum)\b/g, " ")) || /(?<![\w$>:\\])(?:require|include)(?:_once)?\b/i.test(t);
  if (stray(rawLeft) || stray(cleanLeft)) unchecked.push("a use, require or include statement the check cannot parse");
  return { edges, unchecked };
}

/** `{edges: [{specifier, line}], unchecked: [reason]}` for one source file. Edges are de-duplicated. */
export function analyzeSource(path, text) {
  const { edges, unchecked } = /\.php$/i.test(path) ? analyzePhp(path, text) : analyzeScript(path, text);
  const seen = new Set();
  const unique = edges.filter((e) => !seen.has(`${e.specifier}@${e.line}`) && seen.add(`${e.specifier}@${e.line}`));
  return { edges: unique, unchecked };
}
