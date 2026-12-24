import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { CleanText } from "./clean.ts";
import { join } from "node:path";

/** `<home>/quarantine/<project>.<slot>.json`: written when something of a slot could not be removed, read before a slot is made. */
export function quarantineFile(home: string, projectId: string, slotId: string): string {
  return join(home, "quarantine", `${projectId.replace(/[^A-Za-z0-9._-]/g, "_")}.${slotId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

/** Records that the slot has leftovers and must not be used again until a person has removed them and deleted the file. */
export function markQuarantined(home: string, projectId: string, slotId: string, why: { taskId: string; reason: CleanText; at: Date }): string {
  const file = quarantineFile(home, projectId, slotId);
  mkdirSync(join(home, "quarantine"), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ projectId, slotId, taskId: why.taskId, reason: why.reason.slice(0, 500), at: why.at.toISOString() }, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** Refuses to make a slot that is in quarantine: its leftovers (a container that holds a key, a volume) would be reused. */
export function assertNotQuarantined(home: string, projectId: string, slotId: string): void {
  const file = quarantineFile(home, projectId, slotId);
  if (!existsSync(file)) return;
  let note = "";
  try {
    note = String((JSON.parse(readFileSync(file, "utf8")) as { reason?: unknown }).reason ?? "").slice(0, 200);
  } catch {
    note = "unreadable note";
  }
  throw new Error(`slot ${slotId} of ${projectId} is in quarantine (${note}): remove its docker resources by label kiln.slot, then delete ${file}`);
}
