import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#29): only engine/src/state/ changes a task's state. `Store.setTaskStatus` stays for engine/src/run/
// until #27 rewires it to applyTransition. These files may use it; no other file may. The list only shrinks.
const ROOT = new URL("../../../", import.meta.url).pathname;
const ALLOWED: readonly string[] = [
  "engine/src/store/store.ts", // the definition
  "engine/src/store/store.test.ts", // its week 1 test
  "engine/src/run/state.ts", // recordEnd, until #27
];

/** True if the text names the function in any spelling a plain scan can see: call, alias, destructuring, string key, \u escape. */
export function mentionsSetTaskStatus(text: string): boolean {
  const decoded = text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (m, a: string | undefined, b: string | undefined) => {
    const cp = parseInt((a ?? b) as string, 16);
    return cp > 0x10ffff ? m : String.fromCodePoint(cp);
  });
  return /(?<![\p{L}\p{N}_$])setTaskStatus(?![\p{L}\p{N}_$])/u.test(decoded);
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return e.name.endsWith(".ts") || e.name.endsWith(".mjs") ? [p] : [];
  });
}

test("no file outside the allowed list names setTaskStatus", () => {
  const offenders = sources(join(ROOT, "engine")).map((p) => relative(ROOT, p))
    .filter((rel) => !ALLOWED.includes(rel) && rel !== "engine/test/ratchet/set-task-status.test.ts")
    .filter((rel) => mentionsSetTaskStatus(readFileSync(join(ROOT, rel), "utf8")));
  assert.deepEqual(offenders, [], "use applyTransition from engine/src/state/ (see #29), not setTaskStatus");
});

test("every allowed file still exists and still names it (the list may only shrink)", () => {
  for (const rel of ALLOWED) assert.ok(mentionsSetTaskStatus(readFileSync(join(ROOT, rel), "utf8")), `${rel} no longer uses setTaskStatus: remove it from ALLOWED`);
});

test("the scan sees every spelling of the call, and not look-alikes", () => {
  const seen = [
    "store.setTaskStatus(id, 'X')", "const f = store.setTaskStatus.bind(store)", "const { setTaskStatus } = store", "store?.setTaskStatus?.(id, 'X')",
    "store['setTaskStatus'](id, 'X')", "const s = store;\nconst g = s\n  .setTaskStatus;", "store.setTask\\u0053tatus(1)", "store.\\u{73}etTaskStatus(1)", "import { setTaskStatus as go } from './x.ts'",
  ];
  for (const t of seen) assert.ok(mentionsSetTaskStatus(t), t);
  const lookAlikes = ["store.setTaskStatusX(1)", "mysetTaskStatus()", "store.setTaskStat(1)", "const setTaskStatus2 = 1"];
  for (const t of lookAlikes) assert.ok(!mentionsSetTaskStatus(t), t);
});
