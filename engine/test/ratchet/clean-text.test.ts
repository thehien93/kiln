import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet: untrusted text is cleaned in ONE function (run/clean.ts, which calls cleanText of state/decide.ts):
// sanitize, then redact, then cut in bytes. Redacting first leaves part of a secret that has a zero-width character inside.
// So `redact(` and `sanitize(` are never called one by one in run/ or state/. Named limit of a text scan: a name built at
// run time, an alias (`const r = redact`) and code in a string are not seen; `cleanText` itself is the only exception.
const ROOT = new URL("../../../", import.meta.url).pathname;
const DIRS = ["engine/src/run", "engine/src/state"];
const EXEMPT = new Set(["engine/src/state/decide.ts"]);
const CALL = /(?<![.\w])(?:redact|sanitize)\s*\(|makeRedactor\s*\([^)]*\)\s*\(/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

export function offenders(list: readonly string[], text: (rel: string) => string = read): string[] {
  return list.filter((rel) => !EXEMPT.has(rel)).filter((rel) => CALL.test(stripComments(text(rel))));
}

test("run/ and state/ never call redact( or sanitize( one by one", () => {
  const files = DIRS.flatMap((d) => sources(join(ROOT, d))).map((p) => relative(ROOT, p));
  assert.ok(files.length > 10);
  assert.deepEqual(offenders(files), [], "use cleanFor (run/clean.ts)");
});

test("a planted one-by-one call is reported, a call inside a comment or a property is not", () => {
  const planted: Record<string, string> = {
    "engine/src/run/a.ts": "const t = clip(sanitize(redact(x)), 5);",
    "engine/src/run/b.ts": "const t = makeRedactor(env)(x);",
    "engine/src/run/c.ts": "// sanitize(redact(x))\nconst ok = cleanFor(d, x, 5); const y = d.redact; foo({ redact: r }); store.sanitize(1)",
  };
  assert.deepEqual(offenders(Object.keys(planted), (rel) => planted[rel]!), ["engine/src/run/a.ts", "engine/src/run/b.ts"]);
});
