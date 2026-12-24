import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#29): only engine/src/state/ changes the state, stage or counters of a task. These store methods and raw SQL
// stay usable for the week 1 callers below until #27 moves them to applyTransition; the lists only shrink, and a file
// that is not on them may not name the method at all (alias, destructuring, string key and \u escape included).
const ROOT = new URL("../../../", import.meta.url).pathname;
const STATE_DIR = "engine/src/state/";
const STORE = "engine/src/store/store.ts";
const STORE_TEST = "engine/src/store/store.test.ts";

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  setTaskStatus: [STORE, STORE_TEST, "engine/src/run/state.ts"],
  incrementCounter: [STORE, STORE_TEST, "engine/src/run/perform.ts", "engine/src/run/plan-stage.ts", "engine/src/run/steps.ts"],
  commitTransition: [STORE],
  "createTask with a status": [STORE, "engine/src/run/loop.ts", "engine/src/run/model-key.test.ts", "engine/src/run/plan-stage.test.ts", "engine/src/run/hardening.test.ts"],
  "raw SQL on tasks": [],
};

const WORD = (name: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_$])${name}(?![\\p{L}\\p{N}_$])`, "u");

function decode(text: string): string {
  return text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (m, a: string | undefined, b: string | undefined) => {
    const cp = parseInt((a ?? b) as string, 16);
    return cp > 0x10ffff ? m : String.fromCodePoint(cp);
  });
}

/** The text of a call from its name to the matching `)`, or to 2000 characters. Strings are not parsed (named limit). */
function callText(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i < Math.min(text.length, at + 2000); i++) {
    if (text[i] === "(") depth++;
    if (text[i] === ")" && --depth <= 0) return text.slice(at, i + 1);
  }
  return text.slice(at, at + 2000);
}

/** createTask that sets a status, hides its arguments (a variable, a spread) or is read without a call. */
export function createsWithStatus(raw: string): boolean {
  const text = decode(raw);
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_$])createTask(?![\p{L}\p{N}_$])/gu)) {
    const rest = text.slice(m.index + m[0].length);
    if (!/^\s*\(/.test(rest)) return true;
    const call = callText(text, m.index);
    const args = call.slice(call.indexOf("(") + 1);
    if (!/^\s*\{/.test(args) || /\.\.\./.test(args) || WORD("status").test(args)) return true;
  }
  return false;
}

export const SCANS: Readonly<Record<string, (text: string) => boolean>> = {
  setTaskStatus: (t) => WORD("setTaskStatus").test(decode(t)),
  incrementCounter: (t) => WORD("incrementCounter").test(decode(t)),
  commitTransition: (t) => WORD("commitTransition").test(decode(t)),
  "createTask with a status": createsWithStatus,
  "raw SQL on tasks": (t) => /\b(?:UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|DELETE\s+FROM|REPLACE\s+INTO)\s+"?tasks\b/i.test(decode(t)),
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) ? [p] : [];
  });
}

const files = sources(join(ROOT, "engine")).map((p) => relative(ROOT, p)).filter((rel) => rel !== "engine/test/ratchet/task-state-writes.test.ts");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

for (const [name, scan] of Object.entries(SCANS)) {
  test(`only engine/src/state/ and the shrinking allow-list use: ${name}`, () => {
    const allowed = ALLOWED[name] ?? [];
    const offenders = files.filter((rel) => !rel.startsWith(STATE_DIR) && !allowed.includes(rel) && !(name === "raw SQL on tasks" && rel.startsWith("engine/src/store/"))).filter((rel) => scan(read(rel)));
    assert.deepEqual(offenders, [], "use applyTransition from engine/src/state/ (see #29)");
  });

  test(`every file on the allow-list for ${name} still uses it (the list may only shrink)`, () => {
    for (const rel of ALLOWED[name] ?? []) assert.ok(scan(read(rel)), `${rel} no longer does: remove it from ALLOWED`);
  });
}

test("the scans see every spelling of a call, and not look-alikes", () => {
  const seen: Readonly<Record<string, readonly string[]>> = {
    setTaskStatus: ["store.setTaskStatus(id, 'X')", "const f = store.setTaskStatus.bind(store)", "const { setTaskStatus } = store", "store?.setTaskStatus?.(id, 'X')", "store['setTaskStatus'](id, 'X')", "store.setTask\\u0053tatus(1)", "store.\\u{73}etTaskStatus(1)", "import { setTaskStatus as go } from './x.ts'"],
    incrementCounter: ["store.incrementCounter(id, 'infra')", "const { incrementCounter: inc } = store", "store['incrementCounter'](1)", "d.store.incrementCounter\n  (1)"],
    commitTransition: ["store.commitTransition(c)", "const c = store.commitTransition", "store?.commitTransition?.(x)"],
    "createTask with a status": ["store.createTask({ id, project, maxRuns: 1, status: 'RUNNING' })", "store.createTask({ id, project, maxRuns: 1, 'status': x })", "store.createTask(opts)", "store.createTask({ ...opts })", "const make = store.createTask", "store.createTask(\n  { id, project, maxRuns: f(1),\n    status: s })"],
    "raw SQL on tasks": ["db.exec(\"UPDATE tasks SET status = 'DONE'\")", "db.prepare('insert into tasks (id) values (1)')", "db.exec('DELETE FROM tasks')", "db.exec('INSERT OR REPLACE INTO tasks (id) VALUES (1)')", "db.exec('REPLACE INTO tasks (id) VALUES (1)')", "db.exec('UPDATE\ntasks SET a = 1')"],
  };
  const notSeen: Readonly<Record<string, readonly string[]>> = {
    setTaskStatus: ["store.setTaskStatusX(1)", "mysetTaskStatus()", "const setTaskStatus2 = 1"],
    incrementCounter: ["store.incrementCounters(1)", "const myincrementCounter = 1"],
    commitTransition: ["store.commitTransitions(1)", "writeTransition(db, c, now)"],
    "createTask with a status": ["store.createTask({ id: 'a', project: 'p', maxRuns: 2 })", "store.createTask({ id, project, maxRuns: d.cfg.limits.max_runs })", "store.createTasks({ status: 1 })"],
    "raw SQL on tasks": ["db.exec('UPDATE runs SET a = 1')", "db.exec('UPDATE tasks_old SET a = 1')", "db.exec('CREATE TRIGGER x BEFORE UPDATE ON tasks BEGIN SELECT 1; END')"],
  };
  for (const [name, scan] of Object.entries(SCANS)) {
    for (const t of seen[name] ?? []) assert.ok(scan(t), `${name} should see: ${t}`);
    for (const t of notSeen[name] ?? []) assert.ok(!scan(t), `${name} should not see: ${t}`);
    assert.ok((seen[name] ?? []).length > 0 && (notSeen[name] ?? []).length > 0, `${name} has a corpus`);
  }
});
