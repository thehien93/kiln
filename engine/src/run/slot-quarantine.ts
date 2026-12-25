import { listQuarantine, saveQuarantine } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import type { FencedStore } from "./fenced-store.ts";

/**
 * The slot quarantine list is the store's (`slot_quarantine`, store/scheduler-store.ts): one list for `kiln run` and the scheduler, kept
 * across restarts. These are the two calls `run/` needs: record a slot that could not be cleaned, and refuse to make it again.
 */
export function markQuarantined(store: FencedStore, q: { projectId: string; slotId: string; slotIndex: number; taskId: string; reason: string; at: Date }): void {
  saveQuarantine(store, { projectId: q.projectId, slotId: q.slotId, slotIndex: q.slotIndex, taskId: q.taskId, leftover: [], error: q.reason.slice(0, 500), at: q.at.toISOString() });
}

/** Refuses to make a slot that is in quarantine: its leftovers (a container that holds a key, a volume) would be reused. */
export function assertNotQuarantined(store: Store, projectId: string, slotId: string): void {
  const q = listQuarantine(store, projectId).find((x) => x.slotId === slotId);
  if (q === undefined) return;
  throw new Error(`slot ${slotId} of ${projectId} is in quarantine (${q.error.slice(0, 200)}): remove its docker resources by label kiln.slot, then clear the quarantine of the slot in the store (clearQuarantine)`);
}
