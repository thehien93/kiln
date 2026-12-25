import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GLOBAL_OBJECTS, LOADER_IDS, LOADER_STRINGS, META_ALLOWED, analyzeSource, cleanSpecifier } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { tokenize } from "../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { PHP_CODE_RUNNERS, PHP_LOADERS } from "../../../kit/templates/.kiln/lib/arch-php.mjs";
import { REGEX_AFTER_KEYWORD } from "../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { checkArch, parseRules } from "../../../kit/templates/.kiln/lib/arch-check.mjs";
import { installKit, write } from "./helpers.ts";
import { assertLinearWork } from "./cpu-growth.ts";

const BAD = "../bad/x";

/** Forms that name `../bad/x` and must be reported as an edge (the file may also be unchecked). */
const FOUND: [name: string, path: string, text: string][] = [
  ["static", "a.ts", `import x from "${BAD}";`],
  ["multi-line", "a.ts", `import {\n a,\n b\n} from\n "${BAD}";`],
  ["type import", "a.ts", `import type { A } from "${BAD}";`],
  ["export star", "a.ts", `export * from "${BAD}";`],
  ["export star as", "a.ts", `export * as ns from "${BAD}";`],
  ["re-export", "a.ts", `export { a } from "${BAD}";`],
  ["side effect", "a.ts", `import "${BAD}";`],
  ["comment with quote inside the statement", "a.ts", `import { a /* don't */ } from "${BAD}";`],
  ["string export name", "a.ts", `import { "a-b" as c } from "${BAD}";`],
  ["attributes with", "a.ts", `import x from "${BAD}.json" with { type: "json" };`],
  ["attributes assert", "a.ts", `import x from "${BAD}.json" assert { type: "json" };`],
  ["import equals", "a.ts", `import x = require("${BAD}");`],
  ["import type equals", "a.ts", `import type x = require("${BAD}");`],
  ["dynamic", "a.ts", `const m = await import("${BAD}");`],
  ["dynamic template", "a.ts", `const m = await import(\`${BAD}\`);`],
  ["dynamic newline", "a.ts", `await import(\n"${BAD}"\n);`],
  ["require", "a.js", `const m = require("${BAD}");`],
  ["require template", "a.js", `require(\`${BAD}\`)`],
  ["unicode escape", "a.js", 'import x from "\\u002e\\u002e/bad/x";'],
  ["hex escape", "a.js", 'import x from "\\x2e\\x2e/bad/x";'],
  ["braced unicode escape", "a.js", 'import x from "\\u{2e}\\u{2e}/bad/x";'],
  ["line continuation", "a.js", 'import x from "../bad/\\\nx";'],
  ["query", "a.js", `import x from "${BAD}?raw";`],
  ["hash", "a.js", `import x from "${BAD}#frag";`],
  ["regex literal with a quote before", "a.ts", `const r = /'/; import x from "${BAD}";`],
  ["regex literal with a backtick before", "a.js", `const r = /\`/; await import("${BAD}");`],
  ["division before", "a.js", `let i=1,y=1; i++ / y; require("${BAD}")`],
  ["after a string that opens a comment", "a.js", `const s = "/*";\nimport x from "${BAD}";\nconst t = "*/";`],
  ["commented out (over-approximation)", "a.ts", `// import x from "${BAD}";`],
  ["block comment (over-approximation)", "a.ts", `/* import x from "${BAD}"; */`],
  ["tsx", "a.tsx", `import x from "${BAD}";`],
  ["two on a line", "a.ts", `import { a } from "./ok"; import { b } from "${BAD}";`],
  ["backslash path", "a.js", 'import x from "..\\\\bad\\\\x";'],
  ["require with comment inside", "a.js", `const m = require(/*c*/"${BAD}");`],
  ["php use", "a.php", "<?php\nuse App\\Bad\\X;"],
  ["php group use", "a.php", "<?php\nuse App\\Bad\\{X, Y};"],
  ["php group with function and trailing comma", "a.php", "<?php\nuse App\\Bad\\{function f, const C, Y as Z,};"],
  ["php use after code", "a.php", "<?php\nnamespace A; use App\\Bad\\X;"],
  ["php use indented", "a.php", "<?php\n  use App\\Bad\\X as Y;"],
  ["php use function", "a.php", "<?php\nuse function App\\Bad\\f;"],
  ["php use const", "a.php", "<?php\nuse const App\\Bad\\C;"],
  ["php comma list", "a.php", "<?php\nuse A\\Ok, App\\Bad\\X;"],
  ["php namespace-relative name", "a.php", "<?php\nnamespace App;\n$x = new Bad\\X();"],
  ["php alias-relative name", "a.php", "<?php\nuse App as A;\n$x = new A\\Bad\\X();"],
  ["php class name in a single-quoted string", "a.php", "<?php\n$c = 'App\\\\Bad\\\\X';"],
  ["php class name in a double-quoted string", "a.php", '<?php\n$c = "App\\\\Bad\\\\X";'],
  ["php namespace braces", "a.php", "<?php\nnamespace App { $x = new Bad\\X(); }"],
  ["php fully qualified name in a comment", "a.php", "<?php\n// \\App\\Bad\\X is not allowed here\n"],
  ["php fully qualified name", "a.php", "<?php\n$x = new \\App\\Bad\\X();"],
];

test("every form that names a forbidden module is reported as an edge", () => {
  for (const [name, path, text] of FOUND) {
    const specs = analyzeSource(path, text).edges.map((e) => e.specifier.replace(/\\/g, "/"));
    const wanted = path.endsWith(".php") ? "App/Bad/" : "../bad/x";
    assert.ok(specs.some((s) => s.startsWith(wanted)), `${name}: ${JSON.stringify(specs)}`);
  }
});

/** Loader forms that cannot be followed. The file must be unchecked (a gate fails closed), with or without an edge. */
const UNCHECKED: [name: string, path: string, text: string][] = [
  ["escaped require", "a.js", `r\\u0065quire("${BAD}");`],
  ["escaped eval", "a.js", `ev\\u0061l("x");`],
  ["escaped createRequire", "a.mjs", `create\\u0052equire(import.meta.url)("${BAD}");`],
  ["braced escape in an identifier", "a.js", `r\\u{65}quire("${BAD}");`],
  ["import.meta.glob", "a.ts", `const m = import.meta.glob("${BAD}/*.ts");`],
  ["import.meta.glob eager", "a.ts", `import.meta.glob("${BAD}/*.ts", { eager: true });`],
  ["import.meta as a value", "a.ts", "const m = import.meta; m.resolve('x');"],
  ["import.meta computed", "a.ts", `import.meta["resolve"]("${BAD}");`],
  ["importScripts", "a.js", `importScripts("${BAD}.js");`],
  ["process.binding", "a.js", `process.binding("fs");`],
  ["process.getBuiltinModule", "a.js", `process.getBuiltinModule("fs");`],
  ["process.dlopen", "a.js", "process.dlopen(m, f);"],
  ["window computed access", "a.js", "window[name]('x');"],
  ["self computed access", "a.js", "self['x']();"],
  ["global computed access", "a.js", "global[a + b]('x');"],
  ["globalThis built name", "a.js", `globalThis["req" + "uire"]("${BAD}");`],
  ["module computed", "a.js", `module["req" + "uire"]("${BAD}");`],
  ["a string that names a loader", "a.js", `const k = "require";`],
  ["unterminated block comment", "a.ts", "/* never closed\nexport const a = 1;"],
  ["unterminated string", "a.ts", `const s = "oops;\nimport x from "${BAD}";`],
  ["unterminated template", "a.ts", "const s = `oops;\nexport const a = 1;"],
  ["backslash outside a string", "a.ts", "const a = \\;"],
  ["a member named import", "a.ts", `db.import("${BAD}");`],
  ["require as a member", "a.js", `loader.require("${BAD}");`],
  ["require as a value", "a.js", "const f = typeof require;"],
  ["Function as a constructor call", "a.js", `Function("return 1")();`],
  ["require parenthesised", "a.js", `(require)("${BAD}");`],
  ["require alias", "a.js", `const r = require; r("${BAD}");`],
  ["module.require", "a.js", `module.require("${BAD}");`],
  ["module index require", "a.js", `module["require"]("${BAD}");`],
  ["destructured require", "a.js", `const { require: r } = module; r("${BAD}");`],
  ["process.mainModule", "a.js", `process.mainModule.require("${BAD}");`],
  ["globalThis require", "a.js", `globalThis.require("${BAD}");`],
  ["require.resolve", "a.js", `require(require.resolve("${BAD}"));`],
  ["require.call", "a.js", `require.call(null, "${BAD}")`],
  ["require.apply", "a.js", `require.apply(null, ["${BAD}"])`],
  ["require.bind", "a.js", `require.bind(null)("${BAD}")`],
  ["comma require", "a.js", `(0, require)("${BAD}")`],
  ["optional call", "a.js", `require?.("${BAD}")`],
  ["optional import", "a.js", `import?.("${BAD}")`],
  ["createRequire inline", "a.mjs", `createRequire(import.meta.url)("${BAD}");`],
  ["createRequire named", "a.mjs", `const r = createRequire(import.meta.url); r("${BAD}");`],
  ["import.meta.resolve", "a.mjs", `await import(import.meta.resolve("${BAD}"));`],
  ["Reflect.apply", "a.js", `Reflect.apply(require, null, ["${BAD}"])`],
  ["new Function", "a.js", `new Function("return import('${BAD}')")()`],
  ["eval", "a.js", `eval("require('${BAD}')")`],
  ["dynamic concatenation", "a.ts", `await import("../bad/" + "x");`],
  ["dynamic variable", "a.ts", `const p = "${BAD}"; await import(p);`],
  ["dynamic template with substitution", "a.ts", "await import(`../bad/${x}`);"],
  ["import options", "a.ts", `await import("${BAD}", { with: { type: "json" } });`],
  ["require with cast", "a.ts", `require(<string>"${BAD}")`],
  ["module constructor load", "a.js", `module.constructor._load("${BAD}")`],
  ["php require of a computed path", "a.php", `<?php\nrequire_once __DIR__ . "/${BAD}.php";`],
  ["import statement with a non-literal source", "a.ts", "import x from someVariable;"],
  ["import of a template with a substitution", "a.ts", "import x from `../bad/${y}`;"],
  ["php include of a variable", "a.php", "<?php\ninclude $path;"],
  ["php use that the parser does not know", "a.php", "<?php\nuse A\\B\\{C, D}\\E;"],
  ["php use in a string heredoc-like position", "a.php", "<?php\nuse $x;"],
];

test("every loader form that cannot be followed makes the file unchecked", () => {
  for (const [name, path, text] of UNCHECKED) {
    assert.ok(analyzeSource(path, text).unchecked.length > 0, `${name} was not reported as unchecked`);
  }
});

test("the exact static forms alone are not unchecked", () => {
  for (const [path, text] of [
    ["a.ts", `import x from "./a";\nimport "./b";\nexport * from "./c";\nconst d = require("./d");\nconst e = await import("./e");\nimport f = require("./f");\nconsole.log(import.meta.url, import.meta.dirname, import.meta.filename, import.meta.env.MODE);\nconst fn: Function = f;\nclass C { constructor() { this.constructor.name; } }\n// require is mentioned in a comment\n`],
    ["a.php", "<?php\nuse A\\B;\nuse function A\\f;\n$g = function () use ($x) { return $x; };\n"],
  ] as const) assert.deepEqual(analyzeSource(path, text).unchecked, [], path);
});

test("cleanSpecifier decodes escapes and drops ?query and #hash but keeps a leading #", () => {
  assert.equal(cleanSpecifier("\\u002e\\u002e/x?raw"), "../x");
  assert.equal(cleanSpecifier("../x#frag"), "../x");
  assert.equal(cleanSpecifier("#internal/x"), "#internal/x");
});

const RULES = { version: 1, rules: [{ name: "no-bad", from: "src/domain/**", forbid: "src/bad/**" }] };

test("L2: a symlink under a rule's `from` is an explicit unchecked violation", () => {
  const p = installKit();
  try {
    write(p, "real/a.ts", "export const a = 1;\n");
    write(p, "src/domain/ok.ts", "export const ok = 1;\n");
    symlinkSync(join(p.root, "real", "a.ts"), join(p.root, "src", "domain", "link.ts"));
    const v = checkArch(p.root, parseRules(JSON.stringify(RULES))).violations;
    assert.deepEqual(v.map((x) => `${x.rule} ${x.file}`), ["(unchecked) src/domain/link.ts"]);
    mkdirSync(join(p.root, "src2"), { recursive: true });
    symlinkSync(join(p.root, "real"), join(p.root, "src2", "domain"));
    const dir = checkArch(p.root, parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: "src2/domain/**", forbid: "x" }] }))).violations;
    assert.deepEqual(dir.map((x) => `${x.rule} ${x.file}`), ["(unchecked) src/domain/link.ts", "(unchecked) src2/domain"]);
  } finally {
    p.cleanup();
  }
});

test("a file of an unknown type under `from` is unchecked; inert types and excluded paths are not", () => {
  const p = installKit();
  try {
    write(p, "src/domain/a.vue", `<script>import x from "${BAD}"</script>`);
    write(p, "src/domain/b.svelte", "<script></script>");
    write(p, "src/domain/Dockerfile", "FROM x\n");
    write(p, "src/domain/readme.md", "# x\n");
    write(p, "src/domain/data.json", "{}\n");
    write(p, "src/domain/ok.ts", "export const a = 1;\n");
    const v = checkArch(p.root, parseRules(JSON.stringify(RULES))).violations;
    assert.deepEqual(v.map((x) => `${x.rule} ${x.file}`).sort(), ["(unchecked) src/domain/Dockerfile", "(unchecked) src/domain/a.vue", "(unchecked) src/domain/b.svelte"]);
    const excluded = parseRules(JSON.stringify({ ...RULES, exclude: ["**/*.vue", "**/*.svelte", "**/Dockerfile"] }));
    assert.deepEqual(checkArch(p.root, excluded).violations, []);
  } finally {
    p.cleanup();
  }
});

test("a violation found only through an escaped, queried or backslash specifier fails the rule", () => {
  const p = installKit();
  try {
    write(p, "src/domain/a.ts", 'import x from "\\u002e\\u002e/bad/x?raw";\n');
    write(p, "src/domain/b.ts", 'import x from "..\\\\bad\\\\y";\n');
    const v = checkArch(p.root, parseRules(JSON.stringify(RULES))).violations;
    assert.deepEqual(v.map((x) => `${x.rule} ${x.file}`).sort(), ["no-bad src/domain/a.ts", "no-bad src/domain/b.ts"]);
  } finally {
    p.cleanup();
  }
});

test("B2: a symlink anywhere in the tree is reported, also one that hides a covered directory behind another name", () => {
  const p = installKit();
  try {
    write(p, "lib/domain/a.ts", `import x from "${BAD}";\n`);
    symlinkSync(join(p.root, "lib"), join(p.root, "src"));
    write(p, "src2/domain/ok.ts", "export const a = 1;\n");
    const v = checkArch(p.root, parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: "src2/domain/**", forbid: "x" }] }))).violations;
    assert.deepEqual(v.map((x) => `${x.rule} ${x.file}`), ["(unchecked) src"], "src -> lib is outside every rule's from and still reported");
  } finally {
    p.cleanup();
  }
});

test("B2: a rule whose from matches no file is an explicit (no-files) result, not a pass", () => {
  const p = installKit();
  try {
    write(p, "src/other/a.ts", "export const a = 1;\n");
    const v = checkArch(p.root, parseRules(JSON.stringify(RULES))).violations;
    assert.deepEqual(v.map((x) => `${x.rule} ${x.file}`), ["(no-files) no-bad"]);
    assert.match(v[0]?.message ?? "", /matches no file/);
  } finally {
    p.cleanup();
  }
});

const SMALL = 2_500;
const LARGE = 160_000; // 64 times more: linear time grows about 64 times, n^1.5 512 times and quadratic 4096 times, per character 1, 8 and 64
// Every input ends in a valid statement: the scan only finds it if it worked through the whole filler (lesson AR: "slashes" and
// "php unclosed group" grew 1.5x and 3.1x for 8x the input, and nothing showed whether the long input was read at all).
const END_TS = '\nimport s from "./end";\n';
const END_PHP = "\nuse E\\End;\n";

/** B3: growth between two sizes, not a wall-clock limit (issue #98): a linear scan stays well below the quadratic ratio. */
const SHAPES: [name: string, path: string, make: (n: number) => string][] = [
  ["spaces after import", "a.ts", (n) => `import${" ".repeat(n)}`],
  ["spaces before from", "a.ts", (n) => `import x${" ".repeat(n)}from`],
  ["newlines after import", "a.ts", (n) => `import${"\n".repeat(n)}`],
  ["unclosed block comments", "a.ts", (n) => "/*".repeat(n)],
  ["line comments", "a.ts", (n) => "// import x from 'a'\n".repeat(n / 20)],
  ["many imports", "a.ts", (n) => 'import x from "./a";\n'.repeat(n / 20)],
  ["many requires", "a.js", (n) => 'require("./a");\n'.repeat(n / 15)],
  ["unclosed single quotes", "a.ts", (n) => "import '".repeat(n / 8)],
  ["unclosed double quotes", "a.ts", (n) => 'import "'.repeat(n / 8)],
  ["unclosed braces", "a.ts", (n) => "import {".repeat(n / 8)],
  ["unclosed template substitutions", "a.ts", (n) => "`${".repeat(n / 3)],
  ["many exports without from", "a.ts", (n) => "export const a = 1\n".repeat(n / 19)],
  ["slashes", "a.ts", (n) => "/".repeat(n)],
  ["php spaces", "a.php", (n) => `<?php use${" ".repeat(n)}`],
  ["php many uses", "a.php", (n) => `<?php\n${"use A\\B;\n".repeat(n / 9)}`],
  ["php unclosed group", "a.php", (n) => `<?php use A\\{${"B, ".repeat(n / 3)}`],
  ["php names", "a.php", (n) => `<?php ${"A\\".repeat(n / 2)}`],
];

for (const [name, path, make] of SHAPES) {
  test(`B3: time grows about linearly with input size, and the whole input is read: ${name}`, () => {
    const end = path.endsWith(".php") ? END_PHP : END_TS;
    const small = make(SMALL) + end;
    const large = make(LARGE) + end;
    for (const text of [small, large]) {
      const found = analyzeSource(path, text).edges.some((e: { specifier: string }) => e.specifier.endsWith("nd"));
      assert.ok(found, `${name}: the statement after ${text.length} characters was not found: the scan ended early`);
    }
    assertLinearWork(name, { run: () => void analyzeSource(path, small), units: small.length }, { run: () => void analyzeSource(path, large), units: large.length });
  });
}

/** L43: the cases are written out here, apart from the source: a case generated from the list would change with it. The test above reads the real lists and fails on an entry without a case. */
const LISTS = {
  ids: ["createRequire", "eval", "importScripts", "getBuiltinModule", "_load", "mainModule", "dlopen"],
  strings: ["require", "createRequire", "eval", "importScripts", "getBuiltinModule", "_load", "mainModule", "binding", "dlopen", "Function", "constructor"],
  globals: ["globalThis", "global", "window", "self", "process", "module", "Reflect", "exports"],
  meta: ["url", "dirname", "filename", "env"],
  regexKeywords: ["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw", "case", "do", "else", "default", "extends"],
  phpLoaders: ["require", "require_once", "include", "include_once"],
  phpRunners: ["eval", "create_function"],
};
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

test("L43: every entry of every exported list has a case below (the test reads the lists themselves)", () => {
  const cases: [string, Iterable<string>, readonly string[]][] = [
    ["LOADER_IDS", LOADER_IDS, LISTS.ids], ["LOADER_STRINGS", LOADER_STRINGS, LISTS.strings], ["GLOBAL_OBJECTS", GLOBAL_OBJECTS, LISTS.globals],
    ["META_ALLOWED", META_ALLOWED, LISTS.meta], ["REGEX_AFTER_KEYWORD", REGEX_AFTER_KEYWORD, LISTS.regexKeywords],
    ["PHP_LOADERS", PHP_LOADERS, LISTS.phpLoaders], ["PHP_CODE_RUNNERS", PHP_CODE_RUNNERS, LISTS.phpRunners],
  ];
  for (const [name, list, written] of cases) {
    assert.deepEqual([...list].filter((e) => !written.includes(e)), [], `${name}: an entry has no case`);
    assert.deepEqual(written.filter((e) => ![...list].includes(e)), [], `${name}: a case names an entry that is not in the list`);
  }
});

test("L43: every loader identifier, loader string and global object makes the file unchecked on its own", () => {
  for (const id of LISTS.ids) assert.ok(analyzeSource("a.js", `const v = ${id};`).unchecked.length > 0, `identifier ${id}`);
  for (const str of LISTS.strings) assert.ok(analyzeSource("a.js", `const k = "${str}";`).unchecked.length > 0, `string ${str}`);
  for (const g of LISTS.globals) assert.ok(analyzeSource("a.js", `${g}[k];`).unchecked.length > 0, `global ${g}`);
  for (const g of LISTS.globals) assert.ok(analyzeSource("a.js", `${g}?.[k];`).unchecked.length > 0, `global ${g} optional`);
  assert.ok(analyzeSource("a.js", "const a = module.constructor;").unchecked.length > 0, "module.constructor");
  assert.ok(analyzeSource("a.js", "const a = Function;\nnew Function('x');").unchecked.length > 0, "new Function");
  assert.ok(analyzeSource("a.js", "process.binding('x');").unchecked.length > 0, "process.binding");
});

test("L43: every import.meta member of the allowed list is accepted, and nothing else is", () => {
  for (const m of LISTS.meta) assert.deepEqual(analyzeSource("a.js", `const v = import.meta.${m};`).unchecked, [], m);
  for (const m of ["glob", "resolve", "hot", "main"]) assert.ok(analyzeSource("a.js", `const v = import.meta.${m};`).unchecked.length > 0, m);
});

test("L43: after each keyword of the list a slash starts a regex literal that can hold a quote", () => {
  for (const kw of LISTS.regexKeywords) {
    const r = analyzeSource("a.js", `${kw} /'/;\nimport x from "${BAD}";`);
    assert.deepEqual(r.unchecked, [], kw);
    assert.ok(r.edges.some((e) => e.specifier === BAD), kw);
  }
});

test("L43: every PHP loader and code runner of the lists is read as such", () => {
  for (const kw of LISTS.phpLoaders) {
    assert.ok(analyzeSource("a.php", `<?php\n${kw} $path;`).unchecked.length > 0, `${kw} of a variable`);
    assert.ok(analyzeSource("a.php", `<?php\n${kw} "${BAD}.php";`).edges.some((e) => e.specifier === `${BAD}.php`), `${kw} of a literal`);
  }
  for (const kw of LISTS.phpRunners) assert.ok(analyzeSource("a.php", `<?php\n${kw}($x);`).unchecked.length > 0, kw);
  assert.ok(analyzeSource("a.php", "<?php\n$s = <<<EOT\nx\nEOT;\n").unchecked.length > 0, "heredoc");
  assert.deepEqual(analyzeSource("a.php", "<?php\nclass A { use T, U { a as b; } }\n$f = function () use ($x) {};").unchecked, [], "trait use and closure use");
});

test("the tokenizer (own corpus, L47): templates, nested substitutions, regex or division, postfix operators and escapes", () => {
  const kinds = (text: string): string => tokenize(text).tokens.map((t) => `${t.t}:${t.v}`).join(" ");
  assert.equal(kinds("`a${b + `c${d}`}e` + 1"), "tpl:a id:b p:+ tpl:c id:d p:+ n:1");
  assert.deepEqual(tokenize("a / b / c").tokens.map((t) => t.t), ["id", "p", "id", "p", "id"], "division after an identifier");
  assert.deepEqual(tokenize("x = /a\\/b[/]/g").tokens.map((t) => t.t), ["id", "p", "re"], "regex with an escaped slash and a class");
  assert.deepEqual(tokenize("i++ / 2").tokens.map((t) => t.t), ["id", "p", "p", "p", "n"], "division after a postfix operator");
  assert.deepEqual(tokenize("return /x/").tokens.map((t) => t.t), ["id", "re"], "regex after return");
  assert.equal(tokenize("a?.b").tokens[1]?.v, "?.");
  assert.equal(tokenize("a ?.5 : 1").tokens[1]?.v, "?", "?.5 is a conditional");
  assert.equal(tokenize("r\\u0065quire").tokens[0]?.esc, true);
  assert.equal(tokenize('"a\\"b"').tokens.length, 1, "an escaped quote does not end the string");
  assert.ok(tokenize("'a\nb'").problems.length > 0, "a raw newline ends a string and is a problem");
});
