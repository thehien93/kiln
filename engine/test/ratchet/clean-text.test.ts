import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

// Ratchet: untrusted text becomes `CleanText` in ONE place. `sanitize` and the redactor (`makeRedactor`) may be imported, in any form,
// only by a file called clean.ts in engine/src/run/ or engine/src/state/; and `CleanText` is cast (`as CleanText`) only in
// engine/src/state/clean.ts. Everything else gets a `CleanText` from those files, and a function that stores, shows or prompts
// free text takes the type, so the typecheck finds a call that forgot to clean.
//
// How it reads the code: a lexer over the import and export statements (comments removed), not the TypeScript compiler API, which
// TypeScript 7 does not offer as a stable JS module in this repo. Seen: named (also renamed, also `type`-less), default,
// namespace, side-effect, dynamic `import()` (a literal that resolves to a holder, or any non-literal), `export {..} from`,
// `export * from`, `import x = require`, `require(`. Named limits of a scan: code inside a template string or a string, and a
// module that re-exports a holder and is not on HOLDERS (the last is checked: every file that exports the names must be listed).
const ROOT = new URL("../../../", import.meta.url).pathname;
const SRC = join(ROOT, "engine/src");
const SCOPE = ["engine/src/run", "engine/src/state"];
const ALLOWED_IMPORTERS = new Set(["engine/src/run/clean.ts", "engine/src/state/clean.ts"]);
const CAST_FILE = "engine/src/state/clean.ts";
const BANNED_NAMES = new Set(["sanitize", "makeRedactor"]);
/** The files that define or re-export the banned names. */
const HOLDERS = new Set(["engine/src/context/fence.ts", "engine/src/context/index.ts", "engine/src/adapters/agent/redact.ts", "engine/src/adapters/agent/index.ts", "engine/src/git/env.ts"]);

const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) ? [p] : [];
  });
}

const resolvesToHolder = (rel: string, spec: string): boolean => spec.startsWith(".") && HOLDERS.has(relative(ROOT, resolve(dirname(join(ROOT, rel)), spec)));

/** Why `text` (the source of `rel`) imports or re-exports a banned name, or "" when it does not. */
export function importProblems(rel: string, text: string): string[] {
  const t = stripComments(text);
  const out: string[] = [];
  const staticRe = /\b(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*(['"])([^'"]+)\4/gs;
  for (const m of t.matchAll(staticRe)) {
    const [, kind, typeOnly, clause, , spec] = m;
    if (typeOnly !== undefined || !resolvesToHolder(rel, spec!)) continue;
    if (clause!.includes("*")) { out.push(`${kind} * from ${spec}`); continue; }
    const braces = /\{([^}]*)\}/.exec(clause!);
    const outside = clause!.replace(/\{[^}]*\}/, "").replace(/,/g, " ").trim();
    if (kind === "import" && outside !== "") out.push(`default import from ${spec}`);
    for (const part of (braces?.[1] ?? "").split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim();
      if (BANNED_NAMES.has(name)) out.push(`${kind} { ${name} } from ${spec}`);
    }
  }
  for (const m of t.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) {
    const arg = m[1]!.trim();
    const lit = /^(['"])([^'"]+)\1$/.exec(arg);
    if (lit === null) out.push(`dynamic import of a computed module (${arg.slice(0, 30)})`);
    else if (resolvesToHolder(rel, lit[2]!)) out.push(`dynamic import of ${lit[2]}`);
  }
  for (const m of t.matchAll(/\bimport\s+\w+\s*=\s*require\s*\(/g)) out.push(`import = require (${m[0]})`);
  if (/(?<![\w.$])require\s*\(/.test(t)) out.push("require(");
  return out;
}

/** True when the source casts something to `CleanText` (`as`, `as unknown as`, `<CleanText>x`). */
export function castsToCleanText(text: string): boolean {
  const t = stripComments(text);
  return /\bas\s+(?:[\w.]+\s+as\s+)*(?:readonly\s+)?CleanText\b/.test(t) || /<\s*CleanText\s*>\s*[\w(\[{"'`]/.test(t);
}

const inScope = (rel: string): boolean => SCOPE.some((d) => rel.startsWith(`${d}/`)) && !/\.test\.ts$/.test(rel);
const all = sources(SRC).map((p) => relative(ROOT, p));
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const SELF = "engine/test/ratchet/clean-text.test.ts";

test("only a clean.ts of run/ or state/ imports sanitize or the redactor, in any form", () => {
  const files = all.filter(inScope);
  assert.ok(files.length > 20);
  const offenders = files.filter((r) => !ALLOWED_IMPORTERS.has(r)).flatMap((r) => importProblems(r, read(r)).map((p) => `${r}: ${p}`));
  assert.deepEqual(offenders, [], "get a CleanText from run/clean.ts (cleanFor, cleanPlain, say, word)");
});

test("`as CleanText` stands in one file only", () => {
  const offenders = all.filter((r) => r !== SELF && r !== CAST_FILE && castsToCleanText(read(r)));
  assert.deepEqual(offenders, []);
  assert.ok(castsToCleanText(read(CAST_FILE)), "the one cast is still in state/clean.ts");
});

test("every file outside run/ and state/ that defines or re-exports the banned names is on HOLDERS", () => {
  const found = all.filter((r) => !/\.test\.ts$/.test(r) && !inScope(r) && /export\s+(?:async\s+)?(?:function|const)\s+(?:sanitize|makeRedactor)\b|export\s*\{[^}]*\b(?:sanitize|makeRedactor)\b/.test(stripComments(read(r))));
  for (const r of found) assert.ok(HOLDERS.has(r), `${r} exports a banned name and is not on HOLDERS`);
  for (const h of HOLDERS) assert.ok(found.includes(h), `${h} is on HOLDERS and no longer exports a banned name`);
});

test("planted bypasses are reported; the clean spellings are not", () => {
  const bad: Record<string, string> = {
    renamed: 'import { sanitize as s } from "../context/index.ts";',
    namespace: 'import * as c from "../context/fence.ts";',
    defaultImport: 'import redact from "../adapters/agent/redact.ts";',
    mapped: 'import { sanitize } from "../context/fence.ts"; xs.map(sanitize);',
    reexport: 'export { sanitize } from "../context/index.ts";',
    reexportAll: 'export * from "../adapters/agent/index.ts";',
    dynamic: 'const m = await import("../context/fence.ts");',
    computed: 'const m = await import(name);',
    named: 'import { makeRedactor } from "../adapters/agent/index.ts";',
    mixed: 'import { createClaudeRunner, makeRedactor as mk } from "../adapters/agent/index.ts";',
    multiline: 'import {\n  fence,\n  sanitize,\n} from "../context/index.ts";',
    requireIt: 'const x = require("node:fs");',
    importEquals: 'import fs = require("node:fs");',
  };
  for (const [name, text] of Object.entries(bad)) assert.ok(importProblems("engine/src/run/x.ts", text).length > 0, name);
  const good = [
    'import { fence, clip } from "../context/index.ts";', 'import type { sanitize } from "../context/index.ts";', 'import { createClaudeRunner } from "../adapters/agent/index.ts";',
    '// import { sanitize } from "../context/fence.ts";', '/* import * as c from "../context/fence.ts" */ const a = 1;', 'import { cleanFor } from "./clean.ts";',
  ];
  for (const text of good) assert.deepEqual(importProblems("engine/src/run/x.ts", text), [], text);
  for (const text of ["const a = x as CleanText;", "const a = x as unknown as CleanText;", "const a = <CleanText>x;", "const a = x as readonly CleanText;"]) assert.ok(castsToCleanText(text), text);
  for (const text of ["const a: CleanText = say`x`;", "// x as CleanText", "type T = CleanText | undefined;", "function f(x: CleanText) {}"]) assert.ok(!castsToCleanText(text), text);
});
