// B1 of the review of PR #89: the arch tokenizer must see a real import or require, or refuse the file. A case is never
// "no edge and nothing unchecked" for a text that holds a loader (L27, L28, L66). Each case is a form the previous
// tokenizer got wrong, or a form that decides what a slash or a character means.
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSource } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { formatViolation, oneLine } from "../../../kit/templates/.kiln/lib/arch-check.mjs";
import { AMBIGUOUS_BEFORE, CONTROL_HEADS, REGEX_AFTER_KEYWORD, SOFT_KEYWORDS, SPAN_WORDS, tokenize } from "../../../kit/templates/.kiln/lib/arch-tokens.mjs";

const R = 'require("forbidden")';
const seen = (path: string, text: string): boolean => {
  const r = analyzeSource(path, text);
  return r.edges.some((e) => e.specifier === "forbidden") || r.unchecked.length > 0;
};
const edge = (path: string, text: string): boolean => analyzeSource(path, text).edges.some((e) => e.specifier === "forbidden");
const unchecked = (path: string, text: string): boolean => analyzeSource(path, text).unchecked.length > 0;

test("B1a: every JS whitespace and line terminator separates tokens, and the code after it is read", () => {
  for (const sep of ["\u2028", "\u2029", "\u2003", "\u3000", "\u00a0", "\ufeff", "\u2002", "\u202f", "\u205f", "\u1680", "\v", "\f", "\r", "\t"]) {
    const name = `U+${sep.codePointAt(0)?.toString(16)}`;
    assert.ok(edge("a.ts", `x = 1;${sep}${R}`), `before require, ${name}`);
    assert.ok(edge("a.ts", `import${sep}x${sep}from${sep}"forbidden"`), `inside an import, ${name}`);
    assert.equal(unchecked("a.ts", `// comment${sep}'`), sep === "\u2028" || sep === "\u2029" || sep === "\r", `a line comment ends at ${name} only if it is a line terminator`);
  }
});

test("B1a: a character the check does not know is never part of a name: the file is unchecked", () => {
  for (const ch of ["\u200b", "\u00ad", "\u2060", "\u0000", "\u0007", "\u2062", "\ue000", "\u{1f600}", "\u00d7", "\u2212"]) {
    const name = `U+${ch.codePointAt(0)?.toString(16)}`;
    assert.ok(unchecked("a.ts", `x = 1;${ch}${R}`), `between statements, ${name}`);
    assert.ok(unchecked("a.ts", `${ch}require("forbidden")`), `before a name, ${name}`);
    assert.ok(unchecked("a.ts", `require${ch}("forbidden")`), `after a name, ${name}`);
  }
  assert.deepEqual(analyzeSource("a.ts", "const \u00e9t\u00e9 = 'caf\u00e9'; // \u2603\n").unchecked, [], "letters and text in strings and comments are fine");
  assert.deepEqual(analyzeSource("a.ts", "const \u4e2d\u6587 = 1; const a\u200c\u200db = 2;").unchecked, [], "ID_Start, ID_Continue, ZWNJ and ZWJ make names");
});

test("B1a: HTML-like comments hide the rest of the line in a script and are refused", () => {
  assert.ok(unchecked("a.mjs", `x = 1; <!-- ${R}`));
  assert.ok(unchecked("a.mjs", `x = 1;\n--> ${R}`));
  assert.ok(unchecked("a.mjs", `/* a */ --> ${R}`));
  assert.ok(!unchecked("a.mjs", "while (i --> 0) {}"), "a `-->` in the middle of a line is an operator pair");
  for (const text of [`x = 1; <!-- ${R}`, `x = 1;\n--> ${R}`]) assert.ok(edge("a.js", text), "in a .js file the line is read as code, so the edge is seen");
});

test("B1b: a slash after `)`, `}`, a keyword used as a name, and `export default` is never hidden", () => {
  const rows: [string, string][] = [
    ["ifParen", `if (x) /'/.test(y); ${R}; /'/.test(z)`],
    ["whileParen", `while (x) /"/.test(y); ${R}; /"/.test(z)`],
    ["braceRegex", `{}\n/'/.test(y); ${R}; /'/.test(z)`],
    ["propIn", `x = obj.in / 2; ${R}; y = 3 / 4`],
    ["propOf", `x = a.of / 2; ${R}; y = 3 / 4`],
    ["propReturn", `x = a.return / 2; ${R}; y = 3 / 4`],
    ["optionalIn", `x = obj?.in / 2; ${R}; y = 3 / 4`],
    ["exportDefaultRe", `export default /'/.test; ${R}; /'/`],
    ["tsNonNull", `x = a! / 2; ${R}; y = 3 /'/.length`],
    ["typeAssertRe", `x = <any>/'/; ${R}; '`],
    ["tplThenDiv", "x = `${ a }` + /`/.test; " + R + "; `"],
    ["divAfterTpl", "x = `a${b}c` / 2; " + R + "; y = 3 / 4"],
    ["tplEndsTypeof", "x = `${ typeof a }` / 2 / `${1}`; " + R + "; `x`"],
    ["tplSubstRegex", "x = tag`${/'/.test(a)}`; " + R + "; `"],
    ["tplSubstRegex2", "x = `a${b}c${/'/.test(a)}`; " + R + "; `"],
    ["lastKwInTpl", "x = `${ a.in }` / 2; " + R + "; y = 3 / 4"],
    ["arrowRe", `f = x => /'/.test(x); ${R}; /'/`],
    ["postfixDiv", `i++ / 2; ${R}; /'/`],
    ["prefixPlusRe", `a = b + +/'/.x; ${R}; /'/`],
    ["awaitDiv", `await / 2; ${R}; y = 3 /'/.length`],
    ["ofRe", `for (const a of /'/.exec(s)) ${R}; /'/`],
    ["yieldRe", `function* g() { yield /'/; ${R}; /'/ }`],
  ];
  for (const [name, text] of rows) assert.ok(seen("a.ts", text), name);
});

test("B1b: a slash that has one reading is read; ordinary division and regexes stay readable", () => {
  for (const text of ["x = (a + b) / 2;", "x = a / b / c;", "y = arr[0] / 2;", "z = n++ / 2;", "w = f(a) / g(b);", "if (a) { b = 1 }\nx = /ab+c/g.test(s);", "r = /[/]/.test(s); t = a.in / 2;", "const f = (s) => /^a\\/b$/i.test(s);"])
    assert.deepEqual(analyzeSource("a.ts", text).unchecked, [], text);
  assert.ok(edge("a.ts", `x = (a + b) / 2;\nrequire("forbidden");`), "code after a division on the previous line is read");
  assert.ok(edge("a.ts", `x = (a + b) / 2 / c; ${R}`), "two divisions on one line, safe span");
});

test("B1b: when the span up to the next slash holds a quote, brace, bracket, backslash, comment start, loader word or odd character, the file is unchecked", () => {
  const spans = ["'", '"', "`", "{", "}", "[", "\\", "\u2003", "\u00e9", ...SPAN_WORDS];
  for (const s of spans) assert.ok(unchecked("a.ts", `x = {} /${s}/ b;`), `span ${JSON.stringify(s)}`);
  assert.ok(unchecked("a.ts", "x = {} / b // c"), "a comment starts after the second slash in one reading only");
  assert.ok(unchecked("a.ts", "x = {} / b /* c */"), "a block comment starts after the second slash");
  assert.ok(unchecked("a.ts", "x = {} / b /require"), "regex flags would eat the word");
  assert.ok(unchecked("a.ts", "x = {} / b /\\u0072equire"), "an escape after the closing slash");
});

test("L43: every keyword, soft keyword and punctuation of the slash lists changes how a slash is read (cases written apart from the source)", () => {
  assert.deepEqual([...REGEX_AFTER_KEYWORD].sort(), ["case", "default", "delete", "do", "else", "extends", "in", "instanceof", "new", "return", "throw", "typeof", "void"]);
  assert.deepEqual([...SOFT_KEYWORDS].sort(), ["await", "of", "yield"]);
  assert.deepEqual([...AMBIGUOUS_BEFORE].sort(), ["<", ">", "}"]);
  assert.deepEqual([...CONTROL_HEADS].sort(), ["for", "if", "while", "with"]);
  for (const w of CONTROL_HEADS) assert.ok(edge("a.ts", `${w} (x) /'/.test(y); ${R}; /'/.test(z)`), `after the ) of ${w} a slash is a regex`);
  assert.ok(edge("a.ts", `for await (const a of b) /'/.test(y); ${R}; /'/.test(z)`), "for await");
  assert.ok(edge("a.ts", `x = f(y) / 2 + g("a") / 3; ${R}`), "after a call or group a slash is a division, whatever the text holds");
  assert.deepEqual(analyzeSource("a.ts", `x = Math.floor(Date.now() / 1000) + 1; y = ["a", "b"].length / 2;`).unchecked, [], "ordinary division after )");
  assert.equal(tokenize("x.if (y) / 2").tokens.at(-2)?.t, "p", "a member named if is not a control header: the slash is a division");
  assert.equal(tokenize("if (y) /a/").tokens.at(-1)?.t, "re", "a real if header is followed by a regex");
  assert.deepEqual(analyzeSource("a.ts", "f = x => /'/.test(x);").unchecked, [], "after an arrow a slash is always a regex");
  for (const w of ["of", "yield", "await"]) assert.ok(unchecked("a.ts", `${w} /'/; '`), `${w}: ambiguous`);
  for (const p of ["<", ">", "}"]) assert.ok(unchecked("a.ts", `${p} /'/.test(y); ${R}; /'/`), `${p}: the two readings differ`);
  assert.ok(unchecked("a.ts", `x = a! /'/.test(y); ${R}; /'/`), "! after a value: non-null assertion or not");
  assert.deepEqual(analyzeSource("a.ts", "if (!/^a'b$/.test(s)) {}\nx = !!/'/.test(s);").unchecked, [], "! after an operator or a bracket is a prefix: a regex follows");
  assert.deepEqual(SPAN_WORDS, ["import", "export", "require", "eval", "Function", "constructor", "binding", "createRequire", "importScripts", "getBuiltinModule", "_load", "mainModule", "dlopen"]);
});

test("B1c: JSX text with quotes that close on one line cannot hide code in a file that can hold JSX", () => {
  const text = `const a = <div>don't</div>; {${R}}; const b = <p>can't</p>`;
  for (const path of ["a.tsx", "a.jsx", "a.js"]) assert.ok(seen(path, text), path);
  for (const path of ["a.tsx", "a.jsx"]) assert.ok(edge(path, text), `${path}: the require inside the text that looks like a string is an edge`);
  for (const path of ["a.tsx", "a.jsx"]) assert.ok(unchecked(path, `const a = <div>don't</div>; {require(name)}; const b = <p>can't</p>`), `${path}: and a non-static one is unchecked`);
  assert.deepEqual(analyzeSource("a.tsx", `const a = <div>don't</div>; const b = <p>can't</p>;`).unchecked, [], "no loader word, nothing to hide");
  assert.ok(edge("a.tsx", `const a = <a>http://x {${R}}</a>`), "a // inside JSX text swallows the rest of the line: the comment body is read too");
  assert.ok(unchecked("a.tsx", "const a = <a>http://x {require(name)}</a>"), "and a non-static require in it is unchecked");
  for (const path of ["a.ts", "a.mts", "a.cts", "a.mjs", "a.cjs"]) assert.deepEqual(analyzeSource(path, "const s = 'does not import anything'; // we require care").unchecked, [], `${path} cannot hold JSX (no common toolchain reads it there), so prose is fine`);
  assert.deepEqual(analyzeSource("a.ts", "const s = 'x import(y)';").unchecked, [], "a .ts file: a string is a string");
  assert.ok(unchecked("a.jsx", "const s = 'x import(y)';"), "in a file that can hold JSX a string with a dynamic import in it may be JSX text around code");
  assert.deepEqual(analyzeSource("a.jsx", "const s = 'does not import anything'; // we require care").unchecked, [], "plain prose with the words is not a call");
});

test("B1d: .constructor on any receiver, as a member, a string key, a template key or a destructured name, is unchecked", () => {
  const rows = [
    `[].constructor.constructor("return process")()`, `f.constructor("code")()`, `(function(){}).constructor("return require")()`, `const C = (()=>{}).constructor;`,
    `x?.constructor("code")`, `x["constructor"]("code")`, "x[`constructor`]('code')", `const { constructor: F } = f;`, `const { constructor } = f;`, `const o = { constructor: 1 };`,
    `Object.getPrototypeOf(async function(){}).constructor("code")`, `this.constructor.constructor("code")`,
  ];
  for (const text of rows) assert.ok(unchecked("a.ts", text), text);
  for (const text of ["class A { constructor() { super(); } }", "const n = x.constructor.name;", "const n = this?.constructor.name;", "class A { constructor(a: number); constructor(a: any) {} }"])
    assert.deepEqual(analyzeSource("a.ts", text).unchecked, [], text);
});

test("tokens: line numbers count every line terminator once, CRLF as one", () => {
  const lines = (text: string): number[] => tokenize(text).tokens.map((t) => t.line);
  assert.deepEqual(lines("a\nb\r\nc\rd\u2028e\u2029f"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(lines("/* x\r\ny */ a\n`t\r\nu` b"), [2, 3, 4]);
  assert.deepEqual(lines("'a\\\r\nb' c"), [1, 2]);
});

test("PHP: what the reader refuses or reads, by form (no PHP oracle exists here, so each form is a case)", () => {
  const php = (body: string): ReturnType<typeof analyzeSource> => analyzeSource("a.php", `<?php\n${body}`);
  const refused: [string, string][] = [
    ["a block comment that holds ?>", "/* ?> */ require $x;"],
    ["a string that holds ?>", '$s = "?>"; require $x;'],
    ["a // comment that ends at a CR", "// c\r require $x;"],
    ["a backtick shell command", "$o = `ls`;"],
    ["a heredoc", "$s = <<<EOT\nx\nEOT;\n"],
    ["a nowdoc", "$s = <<<'EOT'\nx\nEOT;\n"],
    ["an attribute line", "#[A] require $x;"],
    ["an attribute that holds a require", "#[ require $x ]"],
    ["eval", "eval($code);"],
    ["create_function", "$f = create_function('', $c);"],
    ["require of a variable", "require $path;"],
    ["require of a concatenation", 'require "a" . $b;'],
    ["include in a condition", 'if ($x) include "a.php" . $y;'],
    ["a quote inside an interpolation hides nothing", '$s = "a {$b["x\'"]} c"; require $y;'],
    ["an unterminated string", "$s = 'abc"],
    ["a use that the reader cannot parse", "use ;"],
  ];
  for (const [name, body] of refused) assert.ok(php(body).unchecked.length > 0, name);
  const read: [string, string, string][] = [
    ["a comment between tokens of use", "use /* c */ Forbidden\\Thing;", "Forbidden\\Thing"],
    ["a comment between require and its path", 'require /* c */ "forbidden.php";', "forbidden.php"],
    ["use after a CR line break", "// c\ruse Forbidden\\Thing;", "Forbidden\\Thing"],
    ["a qualified name after an interpolation with quotes", '$s = "{$a["x"]}"; new \\Forbidden\\Thing();', "Forbidden\\Thing"],
    ["an attribute name", "#[\\Forbidden\\Attr]\nclass A {}", "Forbidden\\Attr"],
    ["a name in a comment", "// see Forbidden\\Thing", "Forbidden\\Thing"],
    ["a name in a string", "$c = 'Forbidden\\\\Thing';", "Forbidden\\Thing"],
  ];
  for (const [name, body, spec] of read) assert.ok(php(body).edges.some((e) => e.specifier === spec), name);
  assert.deepEqual(php("// c\u2028 require $x;").unchecked, [], "U+2028 does not end a PHP comment, so the rest is still a comment");
  assert.deepEqual(analyzeSource("a.php", "<html><?php use A\\B; ?> text ?> <?= $x ?>").unchecked, [], "text outside the tags is not code");
});

test("L67: a file name or specifier with control characters, line separators or bidi marks cannot split or disguise a violation line", () => {
  const nasty = "a\nb\u2028c\u2029d\u202ee\u2066f\u0000g\u0085h\rI\u200bj";
  for (const v of [
    { file: nasty, line: 3, rule: "r", specifier: nasty, message: nasty },
    { file: nasty, line: 0, rule: "(unchecked)", specifier: "", message: nasty },
    { file: "", line: 0, rule: "(no-files)", specifier: "", message: nasty },
  ]) assert.doesNotMatch(formatViolation(v), /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066\u200b]/);
  assert.equal(oneLine("src/a b.ts"), "src/a b.ts", "ordinary text is unchanged");
  assert.equal(oneLine("a\u2028b"), "a\\u2028b");
});

test("B1: recover mode (JSX-capable files) reports no problem and keeps reading, so the code after a stray opener is in the tokens", () => {
  const rows: [string, string][] = [
    ["stray /*", `a /* b\n${R}`], ["lone quote", `don't\n${R}`], ["lone double quote", `say "hi\n${R}`], ["lone backtick", `a \`b\n${R}`], ["unterminated ${", `x = \`a\${ b\n${R}`],
    ["regex that does not end", `x = /abc\n${R}`], ["unknown character", `\u2603 ${R}`], ["html comment", `<!-- ${R}`], ["slash both ways", `a </b>'/.test(x); ${R}`],
  ];
  for (const [name, text] of rows) {
    const r = tokenize(text, { recover: true });
    assert.deepEqual(r.problems, [], name);
    assert.ok(r.tokens.some((t) => t.t === "id" && t.v === "require"), `${name}: the require after it is read as code`);
    assert.ok(tokenize(text).problems.length > 0, `${name}: the strict reading still refuses`);
  }
});

test("B1d: `.constructor` directly followed by ==, ===, != or !== is allowed (it cannot be called there); nothing else is", () => {
  for (const text of ["x = o.constructor === Object;", "x = o.constructor !== Y;", "x = o.constructor == Y;", "x = o.constructor != Y;", "if (a.b.constructor === c) {}"]) {
    assert.ok(!unchecked("a.ts", text) && !unchecked("a.tsx", text), text);
  }
  for (const text of ["x = Object === o.constructor;", "o.constructor = 1;", "o.constructor(1);", "x = o.constructor ? 1 : 2;", "x = o.constructor >= 1;", "x = o.constructor => 1;", "o.constructor === Object && o.constructor('x')()", "x = o.constructor\n=== Y; a = o.constructor ;"]) {
    assert.ok(unchecked("a.ts", text), text);
  }
});
