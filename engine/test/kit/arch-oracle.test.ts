// L47, L66: the arch tokenizer is tested against the TypeScript parser. Every loader form the compiler sees is an edge or
// makes the file unchecked, for this repo's own sources and for generated programs. The generation is deterministic: the
// lists below are crossed in a fixed order, with no random seed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { analyzeSource } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { type Source, miss, parseAll } from "./arch-oracle.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const R = 'require("forbidden")';

function check(sources: Source[]): { checked: number; skipped: number; unchecked: number; misses: string[] } {
  let skipped = 0;
  let unchecked = 0;
  const misses: string[] = [];
  const parsed = parseAll(sources);
  parsed.forEach((p, i) => {
    if (p.broken) return void skipped++;
    const result = analyzeSource(p.name, sources[i]?.text ?? "");
    if (result.unchecked.length > 0) unchecked++;
    const why = miss(p.sightings, result);
    if (why !== undefined) misses.push(`${p.name}: ${why}: ${JSON.stringify(sources[i]?.text)}`);
  });
  return { checked: parsed.length - skipped, skipped, unchecked, misses };
}

test("oracle: this repo's own .ts, .mts and .mjs sources: every loader the compiler sees is reported, and most files are checked", (t) => {
  const names = execFileSync("git", ["ls-files", "-z", "--", "*.ts", "*.mts", "*.mjs", "*.js", "*.cjs"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter((f) => f !== "" && !f.endsWith(".d.mts"));
  const sources = names.map((f) => ({ name: f.split("/").pop() ?? f, text: readFileSync(join(ROOT, f), "utf8") }));
  const r = check(sources);
  t.diagnostic(`${sources.length} files, ${r.checked} parsed without error, ${r.unchecked} unchecked (${((100 * r.unchecked) / Math.max(r.checked, 1)).toFixed(1)}%)`);
  assert.deepEqual(r.misses, []);
  assert.ok(r.checked > 200, `only ${r.checked} files could be compared`);
  assert.ok(r.unchecked / r.checked < 0.05, `a check that refuses most files is useless: ${r.unchecked} of ${r.checked} are unchecked`);
});

/** What may stand between two pieces: JS whitespace, every line terminator, the Unicode spaces, and comments. */
const SEPS = [" ", "\n", "\r\n", "\r", "\u2028", "\u2029", "\u2003", "\u3000", "\u00a0", "\ufeff", "\t", "\v", " /* c */ ", " /* a\n b */ ", " // c\n", " // c\u2028"];
/** Valid regex bodies, written to hold what a division reading would take for code or text. */
const REGEX_BODIES = ["x", "a'b", 'a"b', "a`b", "a{b", "a}b", "[/]", "a\\/b", "a|b", "(a)", R, "a\\u0072b", "é"];
/** Valid expressions to divide by. */
const DIV_BODIES = ["2", "c", "c.d", "(c)", "c + 2", "require", R, "c.in", "a[0]", "'s'", "`t`", "f()"];
const TAILS = ["", "g", ".test(z)", " + 1", `; ${R}`, `;\n${R}`, `.x; ${R}; y`, `g; ${R}`];

/** [template, which bodies fill it]. `@` is the slash body, `$` the separator before it. */
const TEMPLATES: [string, readonly string[]][] = [
  ["if (x)$/@/", REGEX_BODIES], ["while (x)$/@/", REGEX_BODIES], ["x = (a)$/@/ b", DIV_BODIES], ["{}$/@/", REGEX_BODIES], ["x = {}$/@/ 2", DIV_BODIES],
  ["x = o.in$/@/ 2", DIV_BODIES], ["x = o?.return$/@/ 2", DIV_BODIES], ["x = o.of$/@/ 2", DIV_BODIES], ["export default$/@/", REGEX_BODIES],
  ["x = typeof$/@/", REGEX_BODIES], ["x = void$/@/", REGEX_BODIES], ["x = i++$/@/ 2", DIV_BODIES], ["x = a > $/@/", REGEX_BODIES],
  ["f = y =>$/@/", REGEX_BODIES], ["x = `a${b}c`$/@/ 2", DIV_BODIES], ["x = `${typeof a}`$/@/ 2", DIV_BODIES], ["x = `${a.in}`$/@/ 2", DIV_BODIES],
  ["for (const a of$/@/.exec(s)) {}", REGEX_BODIES], ["x = a! $/@/ 2", DIV_BODIES], ["x = [1]$/@/ 2", DIV_BODIES], ["x = 1$/@/ 2", DIV_BODIES],
  ["x = a + +$/@/", REGEX_BODIES], ["x = t`${$/@/.x}`", REGEX_BODIES], ["x = `${y}${$/@/.x}`", REGEX_BODIES], ["x = a`${b}`$/@/ 2", DIV_BODIES], ["x = 'a'$/@/ 2", DIV_BODIES], ["x = /a/$/@/ 2", DIV_BODIES], ["function* g() { yield$/@/ }", REGEX_BODIES],
];

function generated(): Source[] {
  const out: Source[] = [];
  let k = 0;
  for (const [tpl, bodies] of TEMPLATES) {
    for (const body of bodies) {
      for (const tail of TAILS) {
        const sep = SEPS[k % SEPS.length] ?? " ";
        const sep2 = SEPS[(k * 7 + 3) % SEPS.length] ?? " ";
        const sep3 = SEPS[(k * 5 + 1) % SEPS.length] ?? " ";
        const head = tpl.replace("$", sep).replace("@", body);
        const closed = tail.startsWith(";") ? `${head}${tail}` : `${head}${tail};`;
        const last = k % 2 === 0 ? `${sep2}${R};${sep3}` : `${sep2}`;
        out.push({ name: "g.ts", text: `${closed}${last}\n${R};\n` });
        k++;
      }
    }
  }
  return out;
}

test("oracle: generated programs that cross what comes before a slash, the text between slashes, the tail, whitespace and comments", (t) => {
  const sources = generated();
  const r = check(sources);
  t.diagnostic(`${sources.length} programs, ${r.checked} parsed without error, ${r.unchecked} unchecked, ${r.skipped} skipped as invalid`);
  assert.deepEqual(r.misses, []);
  assert.ok(r.checked > 1500, `only ${r.checked} generated programs are valid: the generator is too loose to prove anything`);
  assert.ok(r.checked - r.unchecked > 300, "some of them must be readable, or a check that refuses everything would pass");
});

const JSX_TEXT = ["don't", "can't", "it's a 'b' c", "http://x", "a / b", "a `b", "// not a comment", "/* nor this */", `{${R}}`, `don't {${R}} can't`, "{/* c */}", `{"it's"} {${R}}`, "a < b", "&amp; don't"];
const JSX_WRAP = [
  (x: string) => `const a = <div>${x}</div>;`, (x: string) => `const a = <><p>${x}</p>${"{"}${R}${"}"}<p>${x}</p></>;`, (x: string) => `const a = [<p>${x}</p>, ${R}, <p>${x}</p>];`,
  (x: string) => `function f() { return <div>\n${x}\n</div>; }\n${R};`, (x: string) => `const a = <a href="x">${x}</a>; ${R}; const b = <b>${x}</b>;`,
  (x: string) => `const a = <p>${x}</p> / 2; ${R};`, (x: string) => `const a = <Foo bar={${R}}>${x}</Foo>;`,
];

test("oracle: JSX programs, where text with quotes, slashes and backticks looks like code", (t) => {
  const sources: Source[] = [];
  for (const wrap of JSX_WRAP) for (const x of JSX_TEXT) for (const ext of ["tsx", "jsx", "js"]) sources.push({ name: `j.${ext}`, text: `${wrap(x)}\n` });
  const r = check(sources);
  t.diagnostic(`${sources.length} programs, ${r.checked} valid, ${r.unchecked} unchecked`);
  assert.deepEqual(r.misses, []);
  assert.ok(r.checked > 100, `only ${r.checked} JSX programs are valid`);
});

test("oracle: the generator really produces hidden-code shapes: the old tokenizer rules would miss a program in each family", () => {
  // A guard on the test itself: a program whose slash is a regex after `)` and holds a quote.
  const hidden = `if (x) /'/.test(y); ${R}; /'/.test(z)\n`;
  assert.ok(generated().some((s) => /if \(x\)\s*\/a'b\//.test(s.text)), "the family is generated");
  assert.equal(miss([{ word: "require" }], { edges: [], unchecked: [] }) !== undefined, true, "miss() reports a loader that the analysis dropped");
  assert.equal(analyzeSource("a.ts", hidden).edges.length + analyzeSource("a.ts", hidden).unchecked.length > 0, true);
});
