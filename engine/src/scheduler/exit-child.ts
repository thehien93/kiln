// Test child: starts a pending time limit or a lock renewal, then does nothing. It must end by itself.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepLocks } from "../run/lock-keeper.ts";
import { Store, saveQuarantine } from "../store/index.ts";
import { clearQuarantinedSlot, lockProjectSlots } from "./slots.ts";

const store = Store.open(join(mkdtempSync(join(tmpdir(), "kiln-exit-")), "k.sqlite"), { clock: () => new Date() });
if (process.argv[2] === "keep") {
  keepLocks({ store, locks: [store.acquireTaskLock("x")], everyMs: 100, onLost: () => undefined });
} else {
  saveQuarantine(store, { projectId: "p", slotId: "s1", slotIndex: 1, taskId: "p#1", leftover: [], error: "x", at: "2026-12-25T00:00:00.000Z" });
  void clearQuarantinedSlot({ store, projectId: "p", lock: lockProjectSlots(store, "p"), slotId: "s1", destroyTimeoutMs: 300_000, destroy: () => new Promise<void>(() => undefined) }).catch(() => undefined);
}
