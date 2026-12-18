import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { analyzeSource, cleanSpecifier } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { checkArch, parseRules } from "../../../kit/templates/.kiln/lib/arch-check.mjs";
import { installKit, write } from "./helpers.ts";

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
  ["import( inside a comment (token, wherever it is)", "a.ts", "// import(name) is how the loader works\nexport const a = 1;"],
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
    ["a.ts", `import x from "./a";\nimport "./b";\nexport * from "./c";\nconst d = require("./d");\nconst e = await import("./e");\nimport f = require("./f");\nconsole.log(import.meta.url);\n`],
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
    assert.deepEqual(dir.map((x) => `${x.rule} ${x.file}`), ["(unchecked) src2/domain"]);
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
