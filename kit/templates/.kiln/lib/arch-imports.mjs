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
import { SPAN_WORDS, tokenize } from "./arch-tokens.mjs";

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
const isStatic = (t) => t !== undefined && t.t === "s" && t.q !== undefined;

function analyzeTokens(tokens, edges, unchecked, lenient = false) {
  const edge = (tok) => edges.push({ specifier: cleanSpecifier(tok.v), line: tok.line });
  const bad = (tok, why) => unchecked.push(`line ${tok.line}: ${why}`);

  const parseFrom = (k, keyword) => {
    let depth = 0;
    for (let j = k + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.t === "p" && (t.v === "{" || t.v === "(")) depth++;
      else if (t.t === "p" && (t.v === "}" || t.v === ")")) depth--;
      else if (t.t === "p" && t.v === ";" && depth <= 0) return keyword === "import" && !lenient ? bad(tokens[k], "an import statement the check cannot parse") : undefined;
      else if (depth <= 0 && t.t === "p" && t.v === "=" && keyword === "import") return undefined; // import a = require("x")
      else if (t.t === "id" && (t.v === "import" || t.v === "export") && !isP(tokens[j - 1], ".")) break; // the next statement: each token is read by one scan only, so the time stays linear
      else if (depth <= 0 && t.t === "id" && t.v === "from" && tokens[j + 1]?.t === "s") {
        return isStatic(tokens[j + 1]) ? edge(tokens[j + 1]) : bad(tokens[j + 1], "an import source the check cannot read");
      } else if (depth <= 0 && t.t === "id" && t.v === "from" && tokens[j + 1]?.t === "tpl") return bad(tokens[j + 1], "an import source built from a template");
    }
    return keyword === "import" && !lenient ? bad(tokens[k], "an import statement the check cannot parse") : undefined;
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
  // member, a destructured name or a key. Allowed: `.constructor.name` and a class `constructor(`.
  const constructorWord = (k, member) => {
    const harmless = member && isP(tokens[k + 1], ".") && tokens[k + 2]?.v === "name";
    if (member ? !harmless : !isP(tokens[k + 1], "(")) bad(tokens[k], "constructor used other than .constructor.name or a class constructor(");
  };

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.t === "s") {
      if (!lenient && LOADER_STRINGS.has(decodeJsString(t.v))) bad(t, "a string that names a module loader");
      continue;
    }
    if (t.t !== "id") continue;
    if (t.esc) {
      bad(t, "an identifier written with an escape (\\u)");
      continue;
    }
    const member = isP(tokens[k - 1], ".") || isP(tokens[k - 1], "?.");
    if (t.v === "import") importWord(k);
    else if (t.v === "export") parseFrom(k, "export");
    else if (t.v === "require") {
      if (!member && isP(tokens[k + 1], "(") && isStatic(tokens[k + 2]) && isP(tokens[k + 3], ")")) edge(tokens[k + 2]);
      else if (!lenient || isP(tokens[k + 1], "(")) bad(t, "require used other than require(\"literal\")");
    } else if (LOADER_IDS.has(t.v)) bad(t, `a loader the check cannot follow (${t.v})`);
    else if (t.v === "Function" && (isP(tokens[k + 1], "(") || tokens[k - 1]?.v === "new")) bad(t, "the Function constructor");
    else if (t.v === "binding" && member && tokens[k - 2]?.v === "process") bad(t, "process.binding");
    else if (GLOBAL_OBJECTS.has(t.v) && (isP(tokens[k + 1], "[") || (isP(tokens[k + 1], "?.") && isP(tokens[k + 2], "[")))) bad(t, `computed access on ${t.v}`);
    else if (t.v === "constructor") constructorWord(k, member);
  }
}

/**
 * Files that can hold JSX: .jsx and .tsx by name, and .js because Babel presets, Next.js and create-react-app read JSX in it.
 * Not .ts, .mts, .cts (`<T>x` is a type assertion there, so JSX is a syntax error) and not .mjs or .cjs (no common toolchain
 * reads JSX in them without an explicit loader setting; a project that does names them in `exclude` or renames them).
 */
export const JSX_FILE = /\.(jsx|tsx|js)$/i;

const hasLoaderWord = (s) => SPAN_WORDS.some((w) => s.includes(w));

// In a file that can hold JSX, text such as `don't ... can't` or `http://x` can be read as a string or a comment and so hide
// code (`{require("x")}`). A loader word inside any string, comment, regex or template is therefore looked at as code, and
// what it does there that is not a plain import makes the file unchecked.
function analyzeScript(path, text) {
  const { tokens, opaque, problems } = tokenize(text);
  const edges = [];
  const unchecked = problems.map((p) => `cannot read the file: ${p}`);
  analyzeTokens(tokens, edges, unchecked);
  const jsx = JSX_FILE.test(path);
  for (const o of opaque) {
    const body = text.slice(o.start, o.end);
    if (o.kind !== "comment" && !(jsx && hasLoaderWord(body))) continue;
    const found = [];
    const why = [];
    analyzeTokens(tokenize(body).tokens, found, why, true);
    for (const e of found) edges.push({ specifier: e.specifier, line: o.line + e.line - 1 });
    if (jsx) for (const w of why) unchecked.push(`${w} (inside a ${o.kind}, in a file that can hold JSX)`);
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
