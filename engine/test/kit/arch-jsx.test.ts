// B1 of the review of PR #89, JSX-capable files (.jsx, .tsx, .js): text that looks like code must not hide code, and
// ordinary React, Next.js and NestJS files must stay readable. Every opaque span is read as code again (arch-imports.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { REGEX_AFTER_KEYWORD } from "../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { analyzeSource, MAX_SPAN_DEPTH } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { type Source, miss, parseAll } from "./arch-oracle.ts";
import { FIXTURES } from "./arch-fixtures.ts";

const R = 'require("forbidden")';
/** Every loader form the gate claims, as one statement that is valid code. */
const FORMS: [string, string][] = [
  ["require", R], ["import()", 'import("forbidden")'], ["computed module", 'module["req"+"uire"]("forbidden")'], ["computed globalThis", 'globalThis["req"+"uire"]("forbidden")'],
  ["computed global", 'global["req"+"uire"]("forbidden")'], ["computed process", 'process["binding"]("fs")'], ["computed window", 'window["req"+"uire"]("forbidden")'],
  ["computed self", 'self["eval"]("x")'], ["computed exports", 'exports["a"]()'], ["optional computed", 'globalThis?.["req"+"uire"]("forbidden")'],
  ["Reflect.get", 'Reflect.get(module, "req"+"uire")("forbidden")'], ["Reflect.apply", "Reflect.apply(f, null, [])"], ["Function()", 'Function("return require")()("forbidden")'],
  ["new Function", 'new Function("return 1")()'], ["process.binding", 'process.binding("fs")'], ["escaped name", 'r\\u0065quire("forbidden")'], ["escaped braces", 'r\\u{65}quire("forbidden")'],
  ["constructor", 'f.constructor("return 1")()'], ["constructor string", 'f["constructor"]("return 1")()'], ["eval", 'eval("1")'], ["createRequire", 'createRequire(import.meta.url)("forbidden")'],
  ["import.meta", "import.meta.resolve('x')"], ["bare require", "const r = require; r('x')"], ["getBuiltinModule", 'process.getBuiltinModule("fs")'],
];
/** JSX text that the compiler reads as text and a code reading reads as a string, comment or regex. */
const CONTEXTS: [string, (x: string) => string][] = [
  ["apostrophes", (x) => `<div>don't</div>; ${x}; <p>can't</p>;`], ["double quotes", (x) => `<div>say "hi</div>; ${x}; <p>bye" now</p>;`],
  ["backticks", (x) => `<div>a \`b</div>; ${x}; <p>c\` d</p>;`], ["line comment text", (x) => `<div>// see</div>; ${x};`],
  ["block comment text", (x) => `<div>/* see</div>; ${x}; <p>and */</p>;`], ["closing tag slash", (x) => `a = <b>x</b>; c = a </b>'/.test(x); ${x}; '`],
  ["hostile regex shape", (x) => `y = <p>a </p>'/.test(x); ${x}; z = <p>'</p>;`], ["slash text", (x) => `<p>a / b</p>; ${x}; <p>c / d</p>;`],
  ["inside braces", (x) => `<p>don't {${x}} can't</p>;`], ["inside attribute", (x) => `<p a={${x}} b="it's">t</p>;`], ["plain", (x) => `${x};`],
  ["after tags with slash", (x) => `<a>x</a>; <b>y</b>; ${x}; <i>'</i>;`], ["nested quotes", (x) => `<p>'a "b \`c</p>; ${x}; <p>c\` "d' e</p>;`],
];

test("B1: every claimed loader form is seen (an edge or unchecked) behind every kind of JSX text, in .tsx, .jsx and .js; the compiler agrees (oracle)", (t) => {
  const sources: Source[] = [];
  for (const [, form] of FORMS) for (const [, ctx] of CONTEXTS) for (const ext of ["tsx", "jsx", "js"]) sources.push({ name: `j.${ext}`, text: `${ctx(form)}\n` });
  const parsed = parseAll(sources);
  const misses: string[] = [];
  let valid = 0;
  let seenByCheck = 0;
  parsed.forEach((p, i) => {
    const text = sources[i]?.text ?? "";
    const r = analyzeSource(p.name, text);
    if (!p.broken) {
      valid++;
      const why = miss(p.sightings, r);
      if (why !== undefined) misses.push(`${p.name}: ${why}: ${JSON.stringify(text)}`);
    }
    // the check itself, without the compiler: the form must be seen even when this text is not valid code
    if (r.unchecked.length > 0 || r.edges.length > 0) seenByCheck++;
    else misses.push(`${p.name}: nothing seen: ${JSON.stringify(text)}`);
  });
  t.diagnostic(`${sources.length} programs, ${valid} valid for the compiler, ${seenByCheck} seen`);
  assert.deepEqual(misses.slice(0, 5), []);
  assert.ok(valid > 150, `only ${valid} programs are valid: the contexts are too loose to prove anything`);
});

test("B1: the reproductions of the review: computed access, Reflect, an escape and a hostile slash behind JSX text", () => {
  const rows = [
    `<div>don't</div>; module["req"+"uire"]("forbidden"); <p>can't</p>`, `<div>don't</div>; process["mainModule"]; <p>can't</p>`, `<div>don't</div>; globalThis["req"+"uire"]("x"); <p>can't</p>`,
    `<div>don't</div>; Reflect.get(module, "req"+"uire"); <p>can't</p>`, `<div>don't</div>; r\\u0065quire("forbidden"); <p>can't</p>`, `a </b>'/.test(x); require("forbidden")`,
  ];
  for (const text of rows) {
    const r = analyzeSource("a.tsx", text);
    assert.ok(r.unchecked.length > 0 || r.edges.some((e) => e.specifier === "forbidden"), text);
  }
});

test("B1: a loader word right after a keyword inside text is code, whatever the word: `return require;` is not prose", () => {
  for (const kw of [...REGEX_AFTER_KEYWORD, "await", "yield", "export", "import", "of", "as"]) {
    for (const word of ["require", "createRequire", "eval", "constructor"]) {
      const text = `function f() { <p>don't</p>; ${kw} ${word}; <p>can't</p>; }`;
      assert.ok(analyzeSource("a.tsx", text).unchecked.length > 0, text);
    }
  }
  assert.deepEqual(analyzeSource("a.tsx", "// you will need to call it before the constructor, then require a restart\n").unchecked, [], "plain words around it are prose");
});

test("B1: a span that ends in the middle of a loader form is unchecked: `require(` or `import x from ` at its end", () => {
  for (const text of ['const a = "require(";', "const a = 'import x from ';", "// require(", "const a = `export * from `;", "const a = /import {a} from /;"]) {
    assert.ok(analyzeSource("a.jsx", text).unchecked.length > 0, text);
  }
  assert.deepEqual(analyzeSource("a.jsx", "// this will require a restart; import order matters; export is fine\n").unchecked, [], "prose is not a loader form");
});

test("B1: ordinary React, Next.js and NestJS files are readable and give exactly their edges", () => {
  assert.equal(FIXTURES.length, 20);
  for (const f of FIXTURES) {
    const r = analyzeSource(f.name, f.text);
    assert.deepEqual(r.unchecked, [], `${f.name} must be readable`);
    assert.deepEqual([...new Set(r.edges.map((e) => e.specifier))].sort(), [...f.edges].sort(), `${f.name} edges`);
  }
});

test("B1: the compiler finds the same imports in the fixtures (the fixtures are valid code with these edges)", () => {
  const parsed = parseAll(FIXTURES.map((f) => ({ name: f.name, text: f.text })));
  parsed.forEach((p, i) => {
    assert.equal(p.broken, false, `${p.name} must be valid code`);
    const statics = p.sightings.flatMap((s) => ("static" in s ? [s.static] : []));
    assert.deepEqual([...new Set(statics)].sort(), [...(FIXTURES[i]?.edges ?? [])].sort(), p.name);
  });
});

test("B1: a slash in JSX text no longer makes the file unchecked by itself", () => {
  for (const text of ["const a = ok && <b>yes</b>;", "const a = items.map(i => <li>{i}</li>);", 'const a = <p><b>x</b> and {"y"}</p>;', "const a = <p>a / b</p>;"]) {
    assert.deepEqual(analyzeSource("a.tsx", text).unchecked, [], text);
  }
});

test("B1: strings nested deeper than the bound make the file unchecked; the bound is a number, not a hang", () => {
  // string > line comment > string > line comment > template ...: every level is valid text inside the one before
  const wrap = [(x: string) => `"// ${x}"`, (x: string) => `'// ${x}'`, (x: string) => `\`// ${x}\``];
  const nested = (levels: number): string => {
    let text = "x";
    for (let k = 0; k < levels; k++) {
      const w = wrap[k % 3];
      if (w !== undefined) text = w(text);
    }
    return `const a = ${text};`;
  };
  assert.ok(analyzeSource("a.jsx", nested(2 * (MAX_SPAN_DEPTH + 3))).unchecked.some((u) => u.includes("nested more than")), "too deep");
  assert.ok(!analyzeSource("a.jsx", nested(2)).unchecked.some((u) => u.includes("nested more than")), "two levels are fine");
  assert.deepEqual(analyzeSource("a.jsx", 'const a = "x";').unchecked, []);
});

const small = 20_000;
const large = 160_000;
const best = (fn: () => void): number => {
  let m = Infinity;
  for (let k = 0; k < 3; k++) {
    const t = process.hrtime.bigint();
    fn();
    m = Math.min(m, Number(process.hrtime.bigint() - t) / 1e6);
  }
  return m;
};
const SHAPES: [string, (n: number) => string][] = [
  ["apostrophes in JSX text", (n) => "<p>don't</p>\n".repeat(n / 13)], ["nested spans", (n) => `x = "a \\"b ' c\\" d";\n`.repeat(n / 20)],
  ["quotes of every kind", (n) => "'\"`/*".repeat(n / 5)], ["comment in string in comment", (n) => "/* \"// ' ` */ ".repeat(n / 14)],
  ["unclosed templates", (n) => "`${".repeat(n / 3)], ["closing tags", (n) => "</b>'/.test(x); ".repeat(n / 15)], ["one long string", (n) => `"${"it's ".repeat(n / 5)}"`],
  ["deep template nesting", (n) => "`${`".repeat(n / 4)],
];
for (const [name, make] of SHAPES) {
  test(`B1: time in a JSX file grows about linearly with input size: ${name}`, () => {
    analyzeSource("a.tsx", make(2_000));
    const a = make(small);
    const b = make(large);
    const ratio = best(() => analyzeSource("a.tsx", b)) / Math.max(best(() => analyzeSource("a.tsx", a)), 0.5);
    assert.ok(ratio < 30, `8x the input took ${ratio.toFixed(1)}x the time`);
  });
}
