import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#210, lesson O): what a TASK has spent is read in ONE place, `spendWithin` (store/spend.ts), because that is where a person's `kiln resume` refills it
// (spec 4.2, line 326: "budget nạp lại 1 lần"). A second reader, a SELECT over the `run.cost` events, would go on counting the money of before the refill and block
// the resumed task again. Only the store and the reports (metrics/: real money per day, never refilled) read the cost events with SQL.
const ROOT = new URL("../../../", import.meta.url).pathname;
const ALLOWED_PREFIX = ["engine/src/store/", "engine/src/metrics/"];
const SQL_OVER_EVENTS = /(?<![\p{L}\p{N}_$])select(?![\p{L}\p{N}_$])[^;]{0,600}?(?<![\p{L}\p{N}_$])from\s+events(?![\p{L}\p{N}_$])/iu;
const COST = /run\.cost|COST_EVENT/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Files that read the cost events with SQL and are not allowed to. Exported shape: the planted test runs it on any text. */
export function readers(list: readonly string[], text: (rel: string) => string): string[] {
  return list.filter((rel) => !ALLOWED_PREFIX.some((p) => rel.startsWith(p))).filter((rel) => { const t = text(rel); return SQL_OVER_EVENTS.test(t) && COST.test(t); });
}

const files = ["engine/src", "engine/test"].flatMap((d) => sources(join(ROOT, d))).map((p) => relative(ROOT, p));

test("no file outside the store and the reports reads the cost events with SQL: the spend of a task comes from spendWithin", () => {
  assert.deepEqual(readers(files, (rel) => readFileSync(join(ROOT, rel), "utf8")), [], "use store.spendWithin({ taskId, ... })");
});

test("the budget code reads the spend of a task through store.spendWithin", () => {
  const gate = readFileSync(join(ROOT, "engine/src/budget/gate.ts"), "utf8");
  assert.match(gate, /spendWithin/, "budget/gate.ts no longer asks spendWithin: where does it read the spend from?");
});

test("a planted reader is found, the store and a lookalike are not", () => {
  const planted: Record<string, string> = {
    "engine/src/run/own-sum.ts": "db.prepare(\"SELECT sum(x) FROM events WHERE type = 'run.cost'\")",
    "engine/src/budget/sum2.ts": "const q = `select usd from  events where type = ${COST_EVENT}`;",
    "engine/src/store/ok.ts": "SELECT sum(x) FROM events WHERE type = 'run.cost'",
    "engine/src/run/lookalike.ts": "SELECT * FROM events_view WHERE type = 'run.cost'; // FROM eventsX",
    "engine/src/run/no-cost.ts": "SELECT * FROM events WHERE type = 'run.verified'",
    "engine/src/run/prose.ts": "// the rejections are counted from events, as run.cost is",
  };
  assert.deepEqual(readers(Object.keys(planted), (rel) => planted[rel]!), ["engine/src/run/own-sum.ts", "engine/src/budget/sum2.ts"]);
});
