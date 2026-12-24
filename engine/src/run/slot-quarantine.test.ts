import { cleanPlain } from "./clean.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertNotQuarantined, markQuarantined } from "./slot-quarantine.ts";

test("a slot is usable until it is marked, refused after, and usable again once the file is gone", () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-q-"));
  try {
    assert.doesNotThrow(() => assertNotQuarantined(home, "demo", "s1"));
    const file = markQuarantined(home, "demo", "s1", { taskId: "demo#1", reason: cleanPlain("eval container not removed", 100), at: new Date(0) });
    assert.throws(() => assertNotQuarantined(home, "demo", "s1"), /in quarantine \(eval container not removed\).*kiln\.slot/);
    assert.doesNotThrow(() => assertNotQuarantined(home, "demo", "s2"), "another slot is not affected");
    rmSync(file);
    assert.ok(!existsSync(file));
    assert.doesNotThrow(() => assertNotQuarantined(home, "demo", "s1"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
