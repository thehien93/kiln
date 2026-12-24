import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#37): every spawn of every role is admitted by the budget gate, which reserves the run in one transaction
// with its budget check (engine/src/budget/gate.ts, reserveWithBudget). Only engine/src/budget/ may call the store's
// low-level reservations, or insert a row into `runs`. The files below are the callers of week 1 to 3: the list only
// shrinks, and a file that is not on it may not name the method at all (alias, destructuring, string key and \u escape
// included). Named limits of a text scan: a name built at run time (`store["reserve" + "Run"]`) and code in a string.
const ROOT = new URL("../../../", import.meta.url).pathname;
const BUDGET_DIR = "engine/src/budget/";
const STORE = "engine/src/store/store.ts";

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  reserveRun: [
    STORE, "engine/src/store/store.test.ts", "engine/src/store/store.hardening.test.ts", "engine/src/store/store.process.test.ts",
    "engine/src/store/fixtures/worker.ts", "engine/src/checkpoint/recover.test.ts", "engine/src/checkpoint/checkpoint.docker.test.ts", "engine/src/run/model-key.test.ts",
    "engine/src/state/apply.test.ts", "engine/src/store/migration-state.test.ts",
  ],
  reserveRunGated: [STORE],
  "raw SQL on runs": [],
};

const WORD = (name: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_$])${name}(?![\\p{L}\\p{N}_$])`, "u");

function decode(text: string): string {
  return text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (m, a: string | undefined, b: string | undefined) => {
    const cp = parseInt((a ?? b) as string, 16);
    return cp > 0x10ffff ? m : String.fromCodePoint(cp);
  });
}

export const SCANS: Readonly<Record<string, (text: string) => boolean>> = {
  reserveRun: (t) => WORD("reserveRun").test(decode(t)),
  reserveRunGated: (t) => WORD("reserveRunGated").test(decode(t)),
  "raw SQL on runs": (t) => /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+"?runs\b/i.test(decode(t)),
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) ? [p] : [];
  });
}

const SELF = "engine/test/ratchet/run-reservations.test.ts";
const files = sources(join(ROOT, "engine")).map((p) => relative(ROOT, p)).filter((rel) => rel !== SELF);
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

/** Files that name the method and are not allowed to. Exported so the planted-caller test can run it on any list. */
export function offenders(name: string, list: readonly string[], text: (rel: string) => string = read): string[] {
  const scan = SCANS[name]!;
  const allowed = ALLOWED[name] ?? [];
  return list.filter((rel) => !rel.startsWith(BUDGET_DIR) && !allowed.includes(rel) && !(name === "raw SQL on runs" && rel === STORE)).filter((rel) => scan(text(rel)));
}

for (const name of Object.keys(SCANS)) {
  test(`only engine/src/budget/ and the shrinking allow-list use: ${name}`, () => {
    assert.deepEqual(offenders(name, files), [], "reserve through reserveWithBudget (engine/src/budget/gate.ts, #37)");
  });

  test(`every file on the allow-list for ${name} still uses it (the list may only shrink)`, () => {
    const scan = SCANS[name]!;
    for (const rel of ALLOWED[name] ?? []) assert.ok(scan(read(rel)), `${rel} no longer does: remove it from ALLOWED`);
  });
}

test("a planted caller outside the budget module is reported, for each spelling, and a caller inside it is not", () => {
  const planted: Readonly<Record<string, string>> = {
    "engine/src/run/new-role.ts": "store.reserveRun(taskId, 'evaluate')",
    "engine/src/run/alias.ts": "const { reserveRun: go } = store;",
    "engine/src/run/key.ts": "store['reserveRun'](t, 'x')",
    "engine/src/run/escape.ts": "store.reserve\\u0052un(t, 'x')",
    "engine/src/run/gated.ts": "store.reserveRunGated(t, 'x', () => ({ type: 'a', payload: 1 }))",
    "engine/src/run/sql.ts": "db.prepare('insert or replace into runs (task_id) values (?)')",
    "engine/src/budget/ok.ts": "store.reserveRun(t, 'x'); store.reserveRunGated(t, 'x', g);",
    "engine/src/run/lookalike.ts": "store.reserveRuns(t); const reserveRunLater = 1; db.exec('INSERT INTO runs_old (a) VALUES (1)')",
  };
  const text = (rel: string): string => planted[rel]!;
  const list = Object.keys(planted);
  assert.deepEqual(offenders("reserveRun", list, text), ["engine/src/run/new-role.ts", "engine/src/run/alias.ts", "engine/src/run/key.ts", "engine/src/run/escape.ts"]);
  assert.deepEqual(offenders("reserveRunGated", list, text), ["engine/src/run/gated.ts"]);
  assert.deepEqual(offenders("raw SQL on runs", list, text), ["engine/src/run/sql.ts"]);
});
