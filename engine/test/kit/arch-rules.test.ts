import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkArch, globToRegExp, importsOf, parseRules } from "../../../kit/templates/.kiln/lib/arch-check.mjs";
import type { Project } from "./helpers.ts";
import { configure, installKit, passingChecks, runVerify, write } from "./helpers.ts";

const RULES = {
  version: 1,
  rules: [
    { name: "domain-no-infra", from: "src/domain/**", forbid: "src/infra/**", message: "keep the domain pure" },
    { name: "domain-no-pg", from: "src/domain/**", forbid: "pg" },
  ],
};

function withProject(fn: (p: Project) => void): () => void {
  return () => {
    const p = installKit();
    try {
      fn(p);
    } finally {
      p.cleanup();
    }
  };
}

/** A configured project whose V2 has no commands: the arch rules are all it runs. */
function archProject(p: Project, rules: unknown = RULES): void {
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V2 = { commands: [] };
  configure(p, checks);
  write(p, ".kiln/arch-rules.json", typeof rules === "string" ? rules : JSON.stringify(rules));
}

const v2 = (r: ReturnType<typeof runVerify>) => r.result.tiers.find((t) => t.tier === "V2");

test("a project that respects the rules passes V2 on the rules alone", withProject((p) => {
  archProject(p);
  write(p, "src/domain/order.ts", 'import { money } from "./money.ts";\nimport { x } from "../shared/x.ts";\n');
  write(p, "src/infra/db.ts", 'import { order } from "../domain/order.ts";\nimport pg from "pg";\n');
  const r = runVerify(p);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(v2(r)?.status, "pass");
  assert.match(readFileSync(join(p.evidence, "V2-arch-rules.log"), "utf8"), /checked 1 files/);
}));

test("an import that breaks a rule makes V2 fail, names the file and line, and skips V3 and V4", withProject((p) => {
  archProject(p);
  write(p, "src/domain/order.ts", 'import { a } from "./a.ts";\nimport { db } from "../infra/db.ts";\n');
  write(p, "src/infra/db.ts", "export const db = 1;\n");
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.deepEqual(r.result.tiers.map((t) => `${t.tier}:${t.status}`), ["V1:pass", "V2:fail", "V3:skipped", "V4:skipped"]);
  assert.match(v2(r)?.summary ?? "", /src\/domain\/order\.ts:2: domain-no-infra: imports "\.\.\/infra\/db\.ts" \(keep the domain pure\)/);
  assert.match(readFileSync(join(p.evidence, "V2-arch-rules.log"), "utf8"), /order\.ts:2/);
}));

test("the rules run before V2's own commands and a passing command does not hide a violation", withProject((p) => {
  const checks = passingChecks();
  configure(p, checks);
  write(p, ".kiln/arch-rules.json", JSON.stringify(RULES));
  write(p, "src/domain/a.ts", 'import pg from "pg";\n');
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.match(v2(r)?.summary ?? "", /domain-no-pg/);
}));

test("a rules file that cannot be read as rules fails V2 instead of passing", () => {
  for (const bad of ["not json", JSON.stringify({ version: 1, rules: [] }), JSON.stringify({ version: 1, rules: [{ name: "x", from: "a" }] })]) {
    withProject((p) => {
      archProject(p, bad);
      const r = runVerify(p);
      assert.equal(r.code, 1);
      assert.match(v2(r)?.summary ?? "", /arch-rules:/);
    })();
  }
});

test("without a rules file V2 still needs commands, and with V2 off it is skipped", withProject((p) => {
  const checks = passingChecks() as { tiers: Record<string, unknown> };
  checks.tiers.V2 = { commands: [] };
  configure(p, checks);
  assert.equal(existsSync(join(p.root, ".kiln", "arch-rules.json")), false);
  const r = runVerify(p);
  assert.equal(v2(r)?.status, "fail");
  assert.match(v2(r)?.summary ?? "", /no commands/);
}));

test("verify works in a tree with no .git: the check reads files only", withProject((p) => {
  archProject(p);
  write(p, "src/domain/a.ts", "export const a = 1;\n");
  assert.equal(existsSync(join(p.root, ".git")), false);
  assert.equal(runVerify(p).code, 0);
}));

test("importsOf reads every static import form and its line", () => {
  const text = [
    'import a from "a1";', 'import { b,', "  c } from 'a2';", 'import "a3";', 'export * from "a4";',
    'const d = require("a5");', 'const e = await import("a6");',
  ].join("\n");
  assert.deepEqual(importsOf("x.ts", text).sort((l, r) => l.line - r.line), [
    { specifier: "a1", line: 1 }, { specifier: "a2", line: 3 }, { specifier: "a3", line: 4 },
    { specifier: "a4", line: 5 }, { specifier: "a5", line: 6 }, { specifier: "a6", line: 7 },
  ]);
  assert.deepEqual(importsOf("a.php", "<?php\nuse App\\Infra\\Db;\nuse function A\\f as g;\n").map((i) => i.specifier).sort(), ["A\\f", "App\\Infra\\Db"]);
});

test("globToRegExp: ** crosses directories, * does not, dir/** matches dir", () => {
  assert.ok(globToRegExp("src/infra/**").test("src/infra/a/b.ts"));
  assert.ok(globToRegExp("src/infra/**").test("src/infra"));
  assert.ok(!globToRegExp("src/infra/**").test("src/infrastructure/a.ts"));
  assert.ok(globToRegExp("src/*.ts").test("src/a.ts"));
  assert.ok(!globToRegExp("src/*.ts").test("src/a/b.ts"));
  assert.ok(globToRegExp("**/x.ts").test("x.ts"));
  assert.ok(globToRegExp("App\\Infra\\*").test("App\\Infra\\Db"));
});

test("relative specifiers resolve against the importer: directory, index, extension and parent hops", withProject((p) => {
  write(p, "src/domain/deep/a.ts", 'import x from "../../infra";\n');
  write(p, "src/domain/b.ts", 'import y from "../infra/db";\n');
  write(p, "src/domain/c.ts", 'import z from "../shared/ok";\n');
  const { violations } = checkArch(p.root, parseRules(JSON.stringify(RULES)));
  assert.deepEqual(violations.map((v) => `${v.file} ${v.rule}`), ["src/domain/b.ts domain-no-infra", "src/domain/deep/a.ts domain-no-infra"]);
}));

test("node_modules and unrelated files are not scanned; an oversized applicable file is unchecked", withProject((p) => {
  write(p, "node_modules/src/domain/a.ts", 'import pg from "pg";\n');
  write(p, "src/other/a.ts", 'import pg from "pg";\n');
  write(p, "real/a.ts", 'import pg from "pg";\n');
  assert.deepEqual(checkArch(p.root, parseRules(JSON.stringify(RULES))).violations.map((v) => v.rule), ["(no-files)", "(no-files)"], "files under node_modules and src/other are not covered, so both rules match nothing");
  write(p, "src2/domain/big.ts", `// ${"x".repeat(2 * 1024 * 1024)}\n`);
  const rules = { version: 1, rules: [{ name: "r", from: "src2/domain/**", forbid: "pg" }] };
  const { violations } = checkArch(p.root, parseRules(JSON.stringify(rules)));
  assert.deepEqual(violations.map((v) => v.rule), ["(unchecked)"]);
}));

const edges = (path: string, text: string): string[] => importsOf(path, text).map((i) => i.specifier);

test("L21: an empty name, from, forbid or exclude entry in the rules is refused", () => {
  for (const rules of [
    { version: 1, rules: [{ name: "", from: "a/**", forbid: "b/**" }] },
    { version: 1, rules: [{ name: "x", from: "", forbid: "b/**" }] },
    { version: 1, rules: [{ name: "x", from: "a/**", forbid: "" }] },
    { version: 1, rules: [{ name: "x", from: "a/**", forbid: "b/**" }], exclude: [""] },
  ]) assert.throws(() => parseRules(JSON.stringify(rules)), /arch-rules\.json/);
});

test("a file that makes V2 unchecked fails verify, it does not pass", withProject((p) => {
  archProject(p);
  write(p, "src/domain/a.ts", 'const r = require;\nr("../infra/db");\n');
  const r = runVerify(p);
  assert.equal(r.code, 1);
  assert.match(v2(r)?.summary ?? "", /unchecked/);
}));

test("B3: every glob construct matches line terminators in a path or a specifier, and `*` and `?` still stop at a slash", () => {
  for (const t of ["\n", "\r", "\u2028", "\u2029", "\r\n", "\u0085"]) {
    const name = `U+${t.codePointAt(0)?.toString(16)}`;
    const p = installKit();
    try {
      const escaped = [...t].map((c) => `\\u{${c.codePointAt(0)?.toString(16)}}`).join("");
      write(p, `src/domain/a${t}b.ts`, `import x from "../bad/x${escaped}y";\n`);
      for (const [glob, forbid] of [["src/domain/**", "src/bad/**"], ["src/domain/a*b.ts", "src/bad/x*y"], [`src/domain/a${"?".repeat(t.length)}b.ts`, `src/bad/x${"?".repeat(t.length)}y`], ["src/**/a*", "src/bad/**y"], ["src/**b.ts", "src/bad/x**"], ["src/domain/**/a*", `src/bad/x${"?".repeat(t.length)}y`]] as const) {
        const rules = parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: glob, forbid }] }));
        const v = checkArch(p.root, rules).violations;
        assert.deepEqual(v.map((x) => x.rule), ["r"], `${name}: from ${glob} forbid ${forbid}`);
      }
      const never = parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: "src/*/b.ts", forbid: "src/bad/x*" }] }));
      assert.deepEqual(checkArch(p.root, never).violations.map((x) => x.rule), ["(no-files)"], `${name}: * does not cross a slash in a path`);
    } finally {
      p.cleanup();
    }
  }
  const star = globToRegExp("a*b");
  assert.equal(star.test("a/b"), false, "* stops at a slash");
  assert.equal(globToRegExp("a?b").test("a/b"), false, "? stops at a slash");
  for (const t of ["\n", "\r", "\u2028", "\u2029"]) {
    assert.ok(globToRegExp("a**b").test(`a/${t}/b`), "** crosses slashes and terminators");
    assert.ok(globToRegExp("a/**").test(`a/${t}`), "trailing /** matches a name that is a terminator");
    assert.ok(globToRegExp("**/b").test(`${t}/b`), "**/ matches a directory that is a terminator");
  }
});

test("PHP names are case-insensitive, so a forbid glob matches them without case; JS and TS specifiers stay case-sensitive", () => {
  const p = installKit();
  try {
    write(p, "src/domain/A.php", "<?php\nuse APP\\INFRASTRUCTURE\\Db;\nnew \\app\\Infrastructure\\Other();\n");
    write(p, "src/domain/b.ts", 'import x from "PG";\n');
    const rules = parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: "src/domain/**", forbid: "App\\Infrastructure\\*" }, { name: "pg", from: "src/domain/**", forbid: "pg" }] }));
    const v = checkArch(p.root, rules).violations.map((x) => `${x.rule} ${x.file}:${x.line}`);
    assert.deepEqual(v, ["r src/domain/A.php:2", "r src/domain/A.php:3"]);
  } finally {
    p.cleanup();
  }
});

test("PHP case: every way to write a class name passes through the case-insensitive match, fully qualified, aliased, grouped and in code", () => {
  const forms = [
    "use \\app\\infrastructure\\db;", "use app\\Infrastructure\\Db;", "use \\APP\\INFRASTRUCTURE\\{Db, Other};", "use App\\{infrastructure\\db};", "new \\app\\infrastructure\\db();",
    "class A extends \\app\\infrastructure\\db {}", "$x instanceof \\app\\infrastructure\\db;", "$x = \\app\\infrastructure\\db::run();", "function f(\\app\\infrastructure\\db $x) {}",
    "namespace app;\nnew infrastructure\\db();", "use app\\infrastructure as i;\n$x = new i\\db();", "use function \\app\\infrastructure\\run;",
  ];
  const p = installKit();
  try {
    for (const [k, body] of forms.entries()) write(p, `src/domain/F${k}.php`, `<?php\n${body}\n`);
    const rules = parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: "src/domain/**", forbid: "App\\Infrastructure\\*" }] }));
    const hit = new Set(checkArch(p.root, rules).violations.map((v) => v.file));
    assert.deepEqual(forms.filter((_, k) => !hit.has(`src/domain/F${k}.php`)), [], "every form is a violation");
    const lead = parseRules(JSON.stringify({ version: 1, rules: [{ name: "r", from: "src/domain/**", forbid: "\\App\\Infrastructure\\*" }] }));
    assert.equal(new Set(checkArch(p.root, lead).violations.map((v) => v.file)).size, forms.length, "a forbid glob that spells the leading backslash matches the same names");
  } finally {
    p.cleanup();
  }
});
