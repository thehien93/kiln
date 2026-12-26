// F1 of the review of PR #89 (third round): a defence that compares totals over a file can be moved by one decoy. The property
// tested here: ADDING TEXT to a file that is unchecked never makes it clean. It is asserted for the escape rule and for the
// other rules of a file that can hold JSX (the prose exemption, a loader name next to a string, a keyword before a loader
// word, a cut-off import, Reflect), with decoy text before, after and on the same line, in every JSX file type.
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSource, LOADER_STRINGS, MAX_SPAN_DEPTH, spelledWords } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { assertLinearWork } from "./cpu-growth.ts";

const SPECIAL = new Set([..."nrtbfvxu"]);
const hex = (c: string): string => c.charCodeAt(0).toString(16).padStart(2, "0");
/** String-literal bodies that all mean `name`. */
function spellings(name: string): string[] {
  const mid = Math.floor(name.length / 2);
  const idx = [...name].findIndex((c, k) => k > 0 && /[A-Za-z_]/.test(c) && !SPECIAL.has(c));
  return [
    name, `\\x${hex(name[0] ?? "")}${name.slice(1)}`, `\\u00${hex(name[0] ?? "")}${name.slice(1)}`, `\\u{${hex(name[0] ?? "")}}${name.slice(1)}`, `\\u{000000${hex(name[0] ?? "")}}${name.slice(1)}`,
    `\\${(name.charCodeAt(0)).toString(8).padStart(3, "0")}${name.slice(1)}`, `${name.slice(0, idx)}\\${name.slice(idx)}`, `${name.slice(0, mid)}\\\n${name.slice(mid)}`, `${name.slice(0, mid)}\\\r\n\\\u2028${name.slice(mid)}`,
    `\\x${hex(name[0] ?? "")}\\x${hex(name[1] ?? "")}${name.slice(2)}`,
  ];
}
/** Decoys: text that holds the word with a backslash that is no escape, the word plain, quotes, prose with loader words. */
const DECOYS = [
  "// \\require", "/* \\require */", 'const d = "\\require";', 'const d = "\\nrequire";', "// \\x72\\x65quire?", "x.\\require", "// the constructor, then more", "const a = 1;",
  "// eval, and require, and constructor", "<p>don't</p>", '<p>say "hi</p>', "<p>a `b</p>", "}", ")", "// \\constructor \\eval \\Function \\binding", 'const e = "\\\\eval";', "/* ' */", "// ' \" `",
];
const EXTS = ["tsx", "jsx", "js"];
const placements = (form: string, decoy: string): string[] => [`${decoy}\n${form}\n`, `${form}\n${decoy}\n`, `${form}; ${decoy}\n${decoy}\n`, `${decoy}\n${form}\n${decoy}\n${form.includes("//") ? "" : decoy}\n`];

test("F1: a decoy before, after or on the line of an escaped loader name never makes the file clean (the reviewer's e.mjs and v5.ts, then all words and spellings)", () => {
  const stray = `const a = <div>"</div>; const m = module;`;
  const tail = `const b = <p>don't</p>;`;
  const bad: string[] = [];
  let n = 0;
  for (const name of LOADER_STRINGS) {
    for (const body of spellings(name)) {
      const form = `${stray} m["${body}"]("../infra/db"); ${tail}`;
      for (const ext of EXTS) {
        assert.ok(analyzeSource(`a.${ext}`, form).unchecked.length > 0, `the form alone: ${JSON.stringify(form)}`);
        for (const decoy of DECOYS) {
          for (const text of placements(form, decoy)) {
            n++;
            if (analyzeSource(`a.${ext}`, text).unchecked.length === 0 && bad.length < 5) bad.push(JSON.stringify(text));
          }
        }
      }
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(n > 20_000, `${n} combinations`);
});

test("F1: the reviewer's decoys, as written", () => {
  const P = `const a = <div>"</div>; const m = module; m["\\x72equire"]("../infra/db"); const b = <p>don't</p>;\n`;
  const rows = [P + "// \\require\n", P + "/* \\require */\n", P + 'const d = "\\require";\n', P + 'const d = "\\nrequire";\n', P + 'const d = "\\trequire";\n', P + 'const d = "a\\\\require";\n', P + "// \\x72\\x65quire?\n",
    `// \\require\n${P}`, `// \\require \\require\n${P.replace("m[", "m[").replace('")', '")')}m["\\x72equire"]("../infra/db2");\n`, P + `// ${"\\require ".repeat(5)}\n`, P + "x.\\require\n",
    `const a = <div>"</div>; m["\\162equire"]("../infra/db"); const b = <p>don't</p>; // \\require\n`, `const a = <div>"</div>; m["\\x72\\x65quire"]("../infra/db"); const b = <p>don't</p>; // \\require\n`,
    `const a = <div>"</div>; m["\\u{0000072}equire"]("../infra/db"); const b = <p>don't</p>; /* \\require */\n`, `const a = <div>"</div>; f["\\x63onstructor"]("x")(); const b = <p>don't</p>; // \\constructor\n`];
  for (const text of rows) assert.ok(analyzeSource("a.jsx", text).unchecked.length > 0, JSON.stringify(text));
});

function deep(): string {
  let text = "x";
  for (let k = 0; k < 2 * (MAX_SPAN_DEPTH + 3); k++) {
    if (k % 3 === 0) text = `"// ${text}"`;
    else if (k % 3 === 1) text = `'// ${text}'`;
    else text = `\`// ${text}\``;
  }
  return `const a = ${text};`;
}
/** Samples that are unchecked by a rule other than the escape rule, each with the rule it exercises. */
const OTHER: [string, string][] = [
  ["prose: parenthesis", "// (the constructor) is called first"], ["prose: full stop", "// the constructor. then more"], ["prose: hyphen", "/** Calls eval-free parser. */"], ["prose: call", 'throw new Error("require() failed");'],
  ["prose: regex", "const re = /require\\(['\"](.+)['\"]\\)/g;"], ["keyword before", "function f() { <p>don't</p>; return require; <p>can't</p>; }"], ["name next to a string", 'const a = <div>"</div>; m["binding"]("x"); const b = <p>"</p>;'],
  ["name next to a string 2", 'a[ Function"x"]'], ["cut-off import", 'const a = "import x from ";'], ["cut-off require", "// require("], ["Reflect", "Reflect.get(module, n);"], ["computed global", "globalThis[n]();"],
  ["stray quote and eval", `<p>don't</p>; (0, eval)("1"); <p>can't</p>`], ["constructor call", "x.constructor('a')();"], ["loader string", 'const s = "require";'], ["too deep", deep()],
];
test("F1: the same property for the other rules of a JSX-capable file: decoy text before, after and on the line never makes an unchecked file clean", () => {
  const bad: string[] = [];
  for (const [rule, sample] of OTHER) {
    for (const ext of EXTS) {
      assert.ok(analyzeSource(`a.${ext}`, `${sample}\n`).unchecked.length > 0, `the sample alone is unchecked: ${rule}`);
      for (const decoy of DECOYS) {
        const own = sample.startsWith("//") || sample.startsWith("/*");
        const texts = own ? [`${decoy}\n${sample}\n`, `${sample}\n${decoy}\n`] : placements(sample, decoy);
        for (const text of texts) if (analyzeSource(`a.${ext}`, text).unchecked.length === 0 && bad.length < 8) bad.push(`${rule}: ${JSON.stringify(text)}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("F1: spelledWords is linear on hostile input: many \\u{000..., many line continuations, many near-matches", () => {
  const shapes: ((n: number) => string)[] = [
    (n) => `\\u{${"0".repeat(n)}`, (n) => `r${"\\\n".repeat(n / 2)}`, (n) => `\\u{${"0".repeat(n / 8)}72}`.repeat(8), (n) => "\\x7".repeat(n / 3), (n) => "r\\\ne".repeat(n / 4), (n) => "\\".repeat(n),
    (n) => "\\x72\\x65\\x71".repeat(n / 12), (n) => `re${"\\\r\n".repeat(n / 3)}q`, (n) => "\\u{0".repeat(n / 4), (n) => `${"\\\n".repeat(n / 2)}require`, (n) => "reque\\\n".repeat(n / 7),
  ];
  for (const [i, make] of shapes.entries()) {
    const a = make(3_000);
    const b = make(200_000);
    assertLinearWork(`shape ${i}`, { run: () => void spelledWords(a), units: a.length }, { run: () => void spelledWords(b), units: b.length });
  }
});

test("F1: the README names every word the escape rule covers, and the rule covers every word of both lists, in every spelling", async () => {
  const { readFileSync } = await import("node:fs");
  const { SPAN_WORDS } = await import("../../../kit/templates/.kiln/lib/arch-tokens.mjs");
  const readme = readFileSync(new URL("../../../kit/lint-scaffolds/README.md", import.meta.url), "utf8");
  const para = readme.slice(readme.indexOf("The raw text of the file is searched"), readme.indexOf("A loader name next to a string"));
  const words = [...new Set([...SPAN_WORDS, ...LOADER_STRINGS])];
  for (const w of words) {
    assert.ok(para.includes(`\`${w}\``), `README names ${w}`);
    for (const body of spellings(w)) if (body !== w) assert.ok(spelledWords(`x ${body} y`).includes(w), `${w}: ${JSON.stringify(body)}`);
    assert.deepEqual(spelledWords(`x ${w} y\\n`), [], `${w} plain`);
  }
  assert.ok(para.includes("fail-closed") && para.includes("decoy"), "the README names the fail-closed direction");
});
