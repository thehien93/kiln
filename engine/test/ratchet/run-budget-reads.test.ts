import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#27, lesson O): `run_budget_usd` is the per-run limit that the budget gate cuts to what the task and the day have left
// (budget/gate.ts) and that `runBudgetUsd` (run/limits.ts) reads back for a run. Any other code that reads it as a CLI limit
// (the evaluator once did) spends more than the reservation. Test files and fixtures that SET it are not scanned.
const ROOT = new URL("../../../", import.meta.url).pathname;
const ALLOWED_PREFIX = ["engine/src/budget/", "engine/src/contract/"];
// run/limits.ts: the one reader of a run's amount. context/plan-limits.ts: an estimate of a plan's cost, not a limit given to a process.
const ALLOWED_FILES = ["engine/src/run/limits.ts", "engine/src/context/plan-limits.ts"];
const NAME = /(?<![\p{L}\p{N}_$])run_budget_usd(?![\p{L}\p{N}_$])/u;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Files that name the limit and are not allowed to. Exported shape: the planted test runs it on any text. */
export function readers(list: readonly string[], text: (rel: string) => string): string[] {
  return list.filter((rel) => !ALLOWED_PREFIX.some((p) => rel.startsWith(p)) && !ALLOWED_FILES.includes(rel)).filter((rel) => NAME.test(text(rel)));
}

const files = ["engine/src", "engine/test"].flatMap((d) => sources(join(ROOT, d))).map((p) => relative(ROOT, p));
const FIXTURES_THAT_SET_IT = ["engine/src/metrics/test-db.ts", "engine/test/acceptance/harness.ts"];

test("only the budget code reads run_budget_usd; a run's CLI limit is its reservation", () => {
  assert.deepEqual(readers(files.filter((f) => !FIXTURES_THAT_SET_IT.includes(f)), (rel) => readFileSync(join(ROOT, rel), "utf8")), [], "use runBudgetUsd(store, cfg, taskId, runId) (run/limits.ts)");
});

test("every file on the allow-list still reads it (the list may only shrink)", () => {
  for (const rel of [...ALLOWED_FILES, "engine/src/budget/gate.ts", "engine/src/contract/limits.ts"]) assert.match(readFileSync(join(ROOT, rel), "utf8"), NAME, `${rel} no longer does: remove it from the list`);
});

test("a planted reader is found, a lookalike is not", () => {
  const planted: Record<string, string> = {
    "engine/src/run/evaluator-port.ts": "budgetUsd: cfg.limits.run_budget_usd,",
    "engine/src/run/alias.ts": "const { run_budget_usd: b } = limits;",
    "engine/src/run/key.ts": "limits['run_budget_usd']",
    "engine/src/budget/ok.ts": "limits.run_budget_usd",
    "engine/src/run/lookalike.ts": "const my_run_budget_usd_x = 1; // run_budget_usd2",
  };
  assert.deepEqual(readers(Object.keys(planted), (rel) => planted[rel]!), ["engine/src/run/evaluator-port.ts", "engine/src/run/alias.ts", "engine/src/run/key.ts"]);
});
