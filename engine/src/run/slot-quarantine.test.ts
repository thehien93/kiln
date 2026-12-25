import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearQuarantine, Store } from "../store/index.ts";
import { assertNotQuarantined, markQuarantined } from "./slot-quarantine.ts";
import { unfenced } from "./test-kit.ts";

const open = (file: string): Store => Store.open(file, { clock: () => new Date(0) });
const entry = { projectId: "demo", slotId: "s1", slotIndex: 0, taskId: "demo#1", reason: "eval container not removed", at: new Date(0) };

test("a quarantined slot is refused, also by a new process, until a person clears it in the store; other slots are not affected", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-q-"));
  const file = join(dir, "kiln.sqlite");
  try {
    let store = open(file);
    assert.doesNotThrow(() => assertNotQuarantined(store, "demo", "s1"));
    markQuarantined(unfenced(store), entry);
    assert.throws(() => assertNotQuarantined(store, "demo", "s1"), /in quarantine \(eval container not removed\).*kiln\.slot/);
    store.close();
    store = open(file); // a restart: the list is the store's, not memory
    assert.throws(() => assertNotQuarantined(store, "demo", "s1"), /in quarantine/);
    assert.doesNotThrow(() => assertNotQuarantined(store, "demo", "s2"));
    assert.doesNotThrow(() => assertNotQuarantined(store, "other", "s1"));
    assert.equal(clearQuarantine(store, "demo", "s1"), true);
    assert.doesNotThrow(() => assertNotQuarantined(store, "demo", "s1"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
