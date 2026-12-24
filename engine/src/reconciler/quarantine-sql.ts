import { addQuarantineRow, listQuarantineRows, markQuarantineReported, noteQuarantineRetry, removeQuarantineRow } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import type { QuarantineStore, Quarantined } from "./types.ts";

/** The quarantine list of one project in SQLite: the scheduler's rows plus the reconciler's state. It survives a restart. */
export function sqliteQuarantine(store: Store, projectId: string): QuarantineStore {
  return {
    list: (): readonly Quarantined[] => listQuarantineRows(store, projectId),
    add: (q) => addQuarantineRow(store, projectId, q),
    markReported: (slotId, at) => markQuarantineReported(store, projectId, slotId, at),
    noteRetry: (slotId, at, error) => noteQuarantineRetry(store, projectId, slotId, at, error),
    remove: (slotId) => removeQuarantineRow(store, projectId, slotId),
  };
}
