import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#198): only the reconciler's review duty writes the `review.taken` event, and only through its guarded transaction.
// A review reaches an agent only through that one place, where the author's permission was asked and the text was cleaned.
const ROOT = new URL("../../../", import.meta.url).pathname;
const OWNER = "engine/src/reconciler/review-duty.ts";
const ALLOWED = new Set([OWNER, "engine/src/reconciler/review-access.ts", "engine/src/pr/reviews.ts", "engine/src/pr/index.ts", "engine/src/pr/review-events.ts", "engine/src/reconciler/review-duty.test.ts", "engine/src/start/review-process.test.ts"]);

function files(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("the review.taken event is named only by the review duty and the pr module that defines it", () => {
  const bad = files("engine/src").filter((f) => !ALLOWED.has(relative("", f)) && /REVIEW_TAKEN_EVENT|REVIEW_SCAN_EVENT|["'`]review\.(taken|scan)["'`]/.test(readFileSync(join(ROOT, f), "utf8")));
  assert.deepEqual(bad, []);
});

test("the review duty writes the event inside the lock-checked transaction", () => {
  const text = readFileSync(join(ROOT, OWNER), "utf8");
  assert.match(text, /guarded\(\(\) => d\.store\.appendEvent\(\{ taskId: task\.id, type: REVIEW_TAKEN_EVENT/);
  assert.match(text, /renewTaskLock\(lock\)/);
});
