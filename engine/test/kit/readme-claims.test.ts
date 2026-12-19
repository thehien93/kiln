// F2 of the review of PR #89: every claim of the two limits sections of kit/lint-scaffolds/README.md is run as its own
// example, so the README cannot drift from the code. "not seen" is pinned too: a form the README says is not seen must
// produce no edge and no unchecked reason; when the code starts to see it, this test fails and the README is updated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSource } from "../../../kit/templates/.kiln/lib/arch-imports.mjs";

type Outcome = "clean" | "unchecked" | `edge:${string}`;
const run = (path: string, text: string): Outcome => {
  const r = analyzeSource(path, text);
  if (r.unchecked.length > 0) return "unchecked";
  return r.edges.length === 0 ? "clean" : (`edge:${r.edges.map((e) => e.specifier).join(",")}` as Outcome);
};
const rows = (claim: string, path: string, list: [string, Outcome][]): void => {
  test(`README: ${claim}`, () => {
    for (const [text, want] of list) assert.equal(run(path, text), want, `${path}: ${JSON.stringify(text)}`);
  });
};

rows("allowed forms are edges (Scripts, JS and TS allowed)", "a.ts", [
  ['import x from "a";', "edge:a"], ['import {\n  x, // c\n  y,\n} from /* c */ "a";', "edge:a"], ['import j from "./a.json" with { type: "json" };', "edge:./a.json"],
  ['export * from "a";', "edge:a"], ['export { x } from "a";', "edge:a"], ['import "a";', "edge:a"], ['import("a");', "edge:a"], ['require("a");', "edge:a"], ["require(`a`);", "edge:a"],
  ['import a = require("a");', "edge:a"], ["const u = import.meta.url + import.meta.dirname + import.meta.filename + import.meta.env.X;", "clean"],
  ['import x from "\\u0061\\x62c";', "edge:abc"], ['import x from "a\\\nb";', "edge:ab"], ['import x from "a?q=1#h";', "edge:a"], ['import x from "#internal";', "edge:#internal"],
]);
rows("unchecked wherever used (JS and TS)", "a.ts", [
  ["const r = require; r('a');", "unchecked"], ["require.resolve('a');", "unchecked"], ["createRequire(import.meta.url)", "unchecked"], ["eval('1')", "unchecked"], ["importScripts('a')", "unchecked"],
  ["process.getBuiltinModule('fs')", "unchecked"], ["m._load('a')", "unchecked"], ["process.mainModule", "unchecked"], ["process.dlopen(m, 'a')", "unchecked"], ["Function('return 1')", "unchecked"],
  ["new Function('return 1')", "unchecked"], ["process.binding('fs')", "unchecked"], ["import(x)", "unchecked"], ["import('a' + 'b')", "unchecked"], ["import.meta.glob('a')", "unchecked"],
  ["import.meta.resolve('a')", "unchecked"], ["const m = import.meta;", "unchecked"], ["x.import('a')", "unchecked"],
  ...["globalThis", "global", "window", "self", "process", "module", "Reflect", "exports"].map((g): [string, Outcome] => [`${g}["a"]`, "unchecked"]),
  ['const s = "require";', "unchecked"], ['const s = "constructor";', "unchecked"], ["r\\u0065quire('a')", "unchecked"],
  ['f.constructor("code")()', "unchecked"], ['x["constructor"]', "unchecked"], ["const { constructor } = f;", "unchecked"], ["const o = { constructor: 1 };", "unchecked"],
]);
rows("allowed: .constructor.name and a class constructor(; the word require in a comment is fine", "a.ts", [
  ["const n = x.constructor.name;", "clean"], ["class A { constructor() {} }", "clean"], ["// call require here\nconst a = 1;", "clean"], ["/* require(x) */ const a = 1;", "clean"],
  ["// import('forbidden') in a comment", "edge:forbidden"],
]);
rows("the tokenizer refuses (each makes the file unchecked)", "a.ts", [
  ["const a = 1;\u200b", "unchecked"], ["const a = 'x;", "unchecked"], ["/* x", "unchecked"], ["const a = `x", "unchecked"], ["a \\ b", "unchecked"], ["x = 1; <!-- c", "unchecked"], ["x = 1;\n--> c", "unchecked"],
  ["x = a } /'/ 2; y = '", "unchecked"],
]);
rows("slash readings that stay readable", "a.ts", [["x = (a + b) / 2;", "clean"], ["if (!/x/.test(s)) {}", "clean"], ["x = a / b / c;", "clean"], ["return_ = x / 2; y = z / 3;", "clean"]]);
rows("what is NOT seen (Limits): a reference path comment, a global in a variable, a name built at run time on another object", "a.ts", [
  ['/// <reference path="../infra/db.ts" />\nexport const a = 1;', "clean"], ['const g = globalThis; g["req" + "uire"]("forbidden");', "clean"], ['const x: any = {}; x["const" + "ructor"]("a");', "clean"],
  ["Reflect.has(globalThis, 'a');", "clean"], ["Reflect.ownKeys(globalThis);", "clean"], ["Object.entries(module);", "clean"],
]);
rows("what is NOT seen (Limits): Object, vm, worker_threads, child_process, module.register, require.context", "a.ts", [
  ["Object.getOwnPropertyDescriptor(globalThis, 'req' + 'uire');", "clean"], ["import vm from 'vm'; vm.runInThisContext('1');", "edge:vm"], ["new Worker('./a.js');", "clean"],
  ["import cp from 'child_process'; cp.fork('./a.js');", "edge:child_process"], ["import { register } from 'node:module'; register('./h.mjs');", "edge:node:module"],
  ["require.context('./a', true, /\\.js$/);", "unchecked"],
]);
rows("a run-time name handed to Reflect.get or import( IS refused (these are reported)", "a.ts", [
  ["Reflect.get(module, 'req' + 'uire');", "unchecked"], ["Reflect.get(a, n);", "unchecked"], ['import("for" + "bidden");', "unchecked"], ["import(`for${x}`);", "unchecked"],
]);
rows("PHP: names are case-insensitive for forbid, the forms of the PHP paragraph", "a.php", [
  ["<?php\nuse A\\B;", "edge:A\\B"], ["<?php\nuse function A\\f;", "edge:A\\f"], ["<?php\nuse const A\\C;", "edge:A\\C"], ["<?php\nuse A\\B, C\\D;", "edge:A\\B,C\\D"],
  ["<?php\nuse A\\{B, C as D,};", "edge:A\\B,A\\C"], ["<?php\nnamespace App;\nnew Infrastructure\\Db();", "edge:Infrastructure\\Db,App\\Infrastructure\\Db"],
  ["<?php\nrequire 'a.php';", "edge:a.php"], ["<?php\n$f = fn() => 1; $c = function () use ($x) {};", "clean"], ["<?php\neval('1');", "unchecked"], ["<?php\ncreate_function('', '1');", "unchecked"],
  ["<?php\n$x = <<<EOT\na\nEOT;", "unchecked"], ["<?php\n`ls`;", "unchecked"], ["<?php\n$f(1); call_user_func('a'); class_alias('A', 'B'); $c = 'X'; new $c;", "clean"],
  ["<?php\nrequire $x;", "unchecked"], ["<?php\n// see \\App\\Infrastructure\\Db\n", "edge:App\\Infrastructure\\Db"], ["<?php\n$s = 'App\\\\Infrastructure\\\\Db';", "edge:App\\Infrastructure\\Db"],
]);

rows("JSX-capable files: prose that makes the file unchecked (named in the README), and prose that does not", "a.tsx", [
  ["// (the constructor) is called first\nexport const a = 1;", "unchecked"], ["/** Calls eval-free parser. */\nexport const a = 1;", "unchecked"], ['throw new Error("module not found; require() failed");', "unchecked"],
  ["/* the Function(...) form is banned */", "unchecked"], ["const re = /require\\(['\"](.+)['\"]\\)/g;", "unchecked"], ['const s = "eval"; // the word eval', "unchecked"],
  ["// the constructor. then more\nexport const a = 1;", "unchecked"], ["// the constructor, then more\nexport const a = 1;", "clean"], ["// this will require a restart\nexport const a = 1;", "clean"], ['const msg = "this will require a restart";', "clean"],
  ["// TODO: replace require with import\nexport const a = 1;", "clean"], ["export function f(o: object) { return o.constructor === Object; }", "clean"],
]);
rows("outside JSX-capable files the same prose is fine, except a string that names a loader", "a.ts", [
  ["// (the constructor) is called first\nexport const a = 1;", "clean"], ["/** Calls eval-free parser. */\nexport const a = 1;", "clean"], ["/* the Function(...) form is banned */", "clean"],
  ['const s = "eval";', "unchecked"],
]);
