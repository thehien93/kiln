import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchets of the scheduler (#32). Both allow-lists only shrink: a file that no longer matches must be removed from its
// list, and a file that is not on it may not match at all.
const ROOT = new URL("../../../", import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs)$/.test(e.name) ? [p] : [];
  });
}
const isTest = (rel: string): boolean => /\.test\.ts$/.test(rel) || /\.docker\.test\.ts$/.test(rel);
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const under = (dir: string): string[] => sources(join(ROOT, dir)).map((p) => relative(ROOT, p)).filter((r) => !isTest(r));

const WORD = (name: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_$])${name}(?![\\p{L}\\p{N}_$])`, "u");
const decode = (t: string): string => t.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (m, a?: string, b?: string) => {
  const cp = parseInt((a ?? b) as string, 16);
  return cp > 0x10ffff ? m : String.fromCodePoint(cp);
});

/** Leftover slots are removed in one place, `startupSlots` (scheduler/slots.ts), which holds the project's slot lock. */
export const NAMES_SLOT_CLEANUP = (t: string): boolean => ["destroySlot", "listSlots", "removeLeftoverSlots"].some((n) => WORD(n).test(decode(t)));
const SLOT_CLEANUP_ALLOWED: readonly string[] = [
  "engine/src/checkpoint/recover.ts", "engine/src/evaluate/container.ts", "engine/src/evaluate/docker-fixture.ts", "engine/src/evaluate/evaluator.ts",
  "engine/src/run/docker-workspace.ts", "engine/src/scheduler/slots.ts", "engine/src/verify/docker-run.ts", "engine/src/verify/errors.ts",
  "engine/src/verify/report.ts", "engine/src/verify/test-docker.ts", "engine/src/workspace/index.ts", "engine/src/workspace/pool.ts", "engine/src/workspace/slot.ts",
];

test("only the allow-list names destroySlot, listSlots or removeLeftoverSlots outside tests: leftover cleanup goes through startupSlots", () => {
  const offenders = under("engine/src").filter((r) => !SLOT_CLEANUP_ALLOWED.includes(r) && NAMES_SLOT_CLEANUP(read(r)));
  assert.deepEqual(offenders, [], "remove leftover slots with startupSlots (scheduler/slots.ts), which needs the project's slot lock");
  for (const r of SLOT_CLEANUP_ALLOWED) assert.ok(NAMES_SLOT_CLEANUP(read(r)), `${r} no longer names them: remove it from the list`);
});

/** Writes for a task that go straight to the store. Under a scheduler they go through `ctx.write` (the fencing token). */
// Spelled in two halves so that the other ratchets (which scan every file for these names) do not match this file.
const WRITE_NAMES = [["append", "Event"], ["finish", "Run"], ["record", "Handoff"], ["increment", "Counter"], ["setTask", "Status"], ["apply", "Transition"]].map((p) => p.join(""));
export const WRITES_DIRECTLY = (t: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}_$])(?:${WRITE_NAMES.join("|")})\\s*\\(`, "u").test(decode(t));
const DIRECT_WRITERS_ALLOWED: readonly string[] = [
  "engine/src/run/agent.ts", "engine/src/run/perform.ts", "engine/src/run/plan-stage.ts", "engine/src/run/state.ts", "engine/src/run/steps.ts",
];

test("only today's callers in engine/src/run/ write to the store directly; new code writes through ctx.write (fence)", () => {
  const offenders = under("engine/src/run").filter((r) => !DIRECT_WRITERS_ALLOWED.includes(r) && WRITES_DIRECTLY(read(r)));
  assert.deepEqual(offenders, [], "write through RunContext.write (engine/src/scheduler/worker.ts) so a lost lease writes nothing");
  for (const r of DIRECT_WRITERS_ALLOWED) assert.ok(WRITES_DIRECTLY(read(r)), `${r} no longer writes directly: remove it from the list`);
});

test("the scans see the spellings and not look-alikes", () => {
  for (const t of ["destroySlot(a, b)", "import { listSlots } from 'x'", "x.destroy\\u0053lot()"]) assert.ok(NAMES_SLOT_CLEANUP(t), t);
  for (const t of ["destroySlots", "mylistSlots", "destroySlotX()"]) assert.ok(!NAMES_SLOT_CLEANUP(t), t);
  for (const t of ["store.append" + "Event({})", "apply" + "Transition (s, id)", "d.store.finish" + "Run(1, 'x')"]) assert.ok(WRITES_DIRECTLY(t), t);
  for (const t of ["store.append" + "Events(1)", "myappend" + "Event()", "const f = append" + "Event"]) assert.ok(!WRITES_DIRECTLY(t), t);
});
