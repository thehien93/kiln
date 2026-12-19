// F1 of the review of PR #89: a loader name written as a string key, plain or escaped, is seen in a file that can hold JSX
// even when a stray quote, `//`, `/*` or backtick stands on the same line. The escapes are decoded on the RAW text, so no
// misreading of quotes can matter. Every kind of text that recover mode drops is tested below to still reach a reader.
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSource, spelledWords, LOADER_STRINGS } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { tokenize } from "../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { type Source, miss, parseAll } from "./arch-oracle.ts";
import { FIXTURES } from "./arch-fixtures.ts";

const SPECIAL = new Set([..."nrtbfvxu"]);
const TERMINATORS: [string, string][] = [["LF", "\n"], ["CR", "\r"], ["CRLF", "\r\n"], ["U+2028", "\u2028"], ["U+2029", "\u2029"]];

/** The bodies of a string literal that all mean `name`: plain, every kind of escape, every line continuation. */
function spellings(name: string): [string, string][] {
  const hex = (c: string): string => c.charCodeAt(0).toString(16).padStart(2, "0");
  const rest = name.slice(1);
  const mid = Math.floor(name.length / 2);
  const idx = [...name].findIndex((c, k) => k > 0 && /[A-Za-z_]/.test(c) && !SPECIAL.has(c));
  const out: [string, string][] = [
    ["plain", name], ["hex", `\\x${hex(name[0] ?? "")}${rest}`], ["u4", `\\u00${hex(name[0] ?? "")}${rest}`], ["u-brace", `\\u{${hex(name[0] ?? "")}}${rest}`],
    ["octal", `\\${(name.charCodeAt(0)).toString(8).padStart(3, "0")}${rest}`], ["identity", `${name.slice(0, idx)}\\${name.slice(idx)}`],
  ];
  for (const [label, t] of TERMINATORS) out.push([`continuation ${label}`, `${name.slice(0, mid)}\\${t}${name.slice(mid)}`]);
  return out;
}
/** Text that a code reading takes for the start or the end of a string, comment or template. */
const STRAYS = ["", '"', "'", "`", "//", "/*", "don't", "*/", "\\"];

function programs(): Source[] {
  const out: Source[] = [];
  for (const name of LOADER_STRINGS) {
    for (const [, body] of spellings(name)) {
      for (const key of [`"${body}"`, `\`${body}\``]) {
        for (const stray of STRAYS) {
          const form = `m[${key}]("forbidden")`;
          const text = stray === "" ? `${form};\n` : `const a = <div>${stray}</div>; ${form}; const b = <p>${stray}</p>;\n`;
          for (const ext of ["tsx", "jsx", "js"]) out.push({ name: `e.${ext}`, text });
        }
      }
    }
  }
  return out;
}

test("F1: every loader name, plain or escaped any way, as a string key, is seen behind every stray quote, comment opener and backtick on the line (the check, and the compiler as oracle)", (t) => {
  const sources = programs();
  const missed: string[] = [];
  let valid = 0;
  for (let b = 0; b < sources.length; b += 700) {
    const chunk = sources.slice(b, b + 700);
    parseAll(chunk).forEach((p, i) => {
      const text = chunk[i]?.text ?? "";
      const r = analyzeSource(p.name, text);
      if (r.unchecked.length === 0 && missed.length < 5) missed.push(`nothing seen: ${JSON.stringify(text)}`);
      if (p.broken) return;
      valid++;
      const why = miss(p.sightings, r);
      if (why !== undefined && missed.length < 5) missed.push(`${why}: ${JSON.stringify(text)}`);
    });
  }
  t.diagnostic(`${sources.length} programs, ${valid} valid for the compiler`);
  assert.deepEqual(missed, []);
  assert.ok(valid > sources.length / 2, `only ${valid} of ${sources.length} are valid code: the cross product proves too little`);
});

test("F1: the review's reproductions, on the same line as a stray quote", () => {
  for (const text of [
    'const a = <div>"</div>; m["\\x72equire"]("../infra/db"); const b = <p>don\'t</p>', 'const a = <div>"</div>; m["r\\\nequire"]("../infra/db"); const b = <p>don\'t</p>',
    'const a = <div>"</div>; m["re\\quire"]("../infra/db"); const b = <p>don\'t</p>',
  ]) assert.ok(analyzeSource("a.jsx", text).unchecked.length > 0, text);
});

test("F1: spelledWords: every escape form of a character, every line continuation; plain text and escapes that are not spellings give nothing", () => {
  for (const [label, text] of [
    ["hex", "\\x72equire"], ["hex lower digit letter", "\\x5floa" + "d"], ["hex upper digit letter", "\\x6DainModule"], ["u4", "\\u0072equire"], ["u4 digits upper", "\\u005Fload"], ["brace", "\\u{72}equire"], ["brace zeros", "\\u{000072}equire"], ["octal", "\\162equire"],
    ["identity", "re\\quire"], ["two escapes", "\\x72\\x65quire"], ["all escaped", "\\162\\145\\161\\165\\151\\162\\145"], ["Function F", "\\x46unction"],
    ["_load", "\\x5Fload"], ["underscore octal", "\\137load"],
  ] as [string, string][]) assert.notDeepEqual(spelledWords(text), [], label);
  for (const [label, t] of TERMINATORS) assert.deepEqual(spelledWords(`re\\${t}quire`), ["require"], label);
  assert.deepEqual(spelledWords("r\\\n\\\r\n\\\u2028equire"), ["require"], "several continuations in a row");
  assert.deepEqual(spelledWords("\\\\x72equire"), ["require"], "a doubled backslash is not decided: it counts (fail closed)");
  assert.deepEqual(spelledWords("\\x65val"), ["eval"], "hex digits in both cases");
  assert.deepEqual(spelledWords("\\x45val"), [], "an escape of another character (E) is not a spelling of e");
  for (const plain of ["require", "// \\require", '"\\nrequire"', '"\\trequire"', "\\x7", "\\u{110000}", "\\uZZ", "a\\x72", "\\bequire", "\\ueval", "x\\\ny", "\\"]) assert.deepEqual(spelledWords(plain), [], plain);
  assert.deepEqual(spelledWords("\\q\\u{0}"), [], "no word");
});

test("F1: an escape that does not spell a loader word is not a reason: the 20 fixtures stay readable; prose with escapes is fine", () => {
  for (const f of FIXTURES) assert.deepEqual(analyzeSource(f.name, f.text).unchecked, [], f.name);
  assert.deepEqual(analyzeSource("a.tsx", 'const s = "caf\\u00e9 \\n \\x41 \\101"; const re = /\\w+\\/\\d/;').unchecked, []);
  assert.deepEqual(analyzeSource("a.tsx", 'const s = "require"; // not an escape, and a plain loader name is reported by its own rule').unchecked.length > 0, true);
});

test("F1: what recover mode drops still reaches a reader: a quote, `/*`, a backtick, an unknown character, a backslash, a bad \\u", () => {
  const R = 'require("forbidden")';
  const dropped: [string, string][] = [
    ["a lone quote", "don't"], ["a lone double quote", 'say "hi'], ["a stray /*", "a /* b"], ["a lone backtick", "a `b"], ["an unknown character", "\u2603"], ["a stray backslash", "a \\ b"],
    ["a bad \\u escape", "\\uZZ"], ["a bad \\u{ escape", "\\u{zz}"], ["a \\u cut off by a quote", '\\u"'], ["a \\u cut off by a paren", "\\u("], ["html comment open", "<!--"],
    ["html comment close", "\n-->"], ["a regex that does not end", "x = /abc"], ["an unterminated ${", "`${"],
  ];

  for (const [name, text] of dropped) {
    const r = tokenize(`${text}\n${R}`, { recover: true });
    assert.deepEqual(r.problems, [], name);
    assert.ok(r.tokens.some((k) => k.t === "id" && k.v === "require"), `${name}: require is in the tokens`);
    const seen = analyzeSource("a.tsx", `${text}\n${R}`);
    assert.ok(seen.edges.some((e) => e.specifier === "forbidden"), `${name}: the edge after it is reported`);
  }
  // the dropped backslash carries meaning only as an escape, and escapes are decoded on the raw text
  for (const spelled of ['"\\x72equire"', '"r\\\nequire"', '"\\u0072equire"']) {
    assert.ok(analyzeSource("a.jsx", `const a = <i>"</i>; m[${spelled}](); <i>'</i>`).unchecked.length > 0, spelled);
  }
});

test("F1: a loader name directly before or after a string is code, on either side (quotes of a key paired with other quotes)", () => {
  for (const name of LOADER_STRINGS) {
    assert.ok(analyzeSource("a.jsx", `a[ ${name}"x"]`).unchecked.length > 0, `${name} before a string`);
    assert.ok(analyzeSource("a.jsx", `a["x" ${name}]`).unchecked.length > 0, `${name} after a string`);
    assert.ok(analyzeSource("a.jsx", `a[\`x\` ${name}]`).unchecked.length > 0, `${name} after a template`);
  }
  assert.deepEqual(analyzeSource("a.jsx", 'const binding = "x"; <input binding="y" />; const Function2 = `a`;').unchecked, [], "a name with a string only after an operator is a plain use");
});
