import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { oneLine } from "../run/switches.ts";
import { SlotNotQuarantined, clearQuarantinedSlot, lockProjectSlots, unlockProjectSlots } from "../scheduler/index.ts";
import { openReadOnly } from "../metrics/index.ts";
import { Store, StoreError } from "../store/index.ts";
import { quarantineOf } from "./readonly.ts";
import { SlotDestroyError } from "../workspace/index.ts";
import type { ReadContext } from "./status.ts";
import { homeFor } from "./status.ts";

export const SLOTS_USAGE = `  slots [--project <id>] [--home <dir>]   List the slots in quarantine, with the reason and the time
  slots clear <slot> --project <id> [--home <dir>]   Remove the slot (s<N>) by its exact name and label; it leaves the list only when docker confirms that nothing of it is left`;

/** What removes a slot: it needs the project lock proof. Default `clearQuarantinedSlot` (scheduler/slots.ts), the only place that removes slots. */
export type ClearSlot = typeof clearQuarantinedSlot;
export type SlotsContext = ReadContext & { clear?: ClearSlot };

const SLOT_NAME = /^s\d+$/;
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]*$/;

const ageOf = (at: string, now: Date): string => {
  const min = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60_000));
  return min < 120 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} d`;
};

export async function slotsCommand(args: string[], io: Io, ctx: SlotsContext, defaultHome: string): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" }, home: { type: "string" } } });
  const path = join(homeFor(values.home, ctx, defaultHome), "kiln.sqlite");
  if (!existsSync(path)) {
    io.stderr(`kiln slots: no database at ${oneLine(path)}: nothing has run in this home\n`);
    return 1;
  }
  if (positionals[0] === "clear") {
    const store = Store.open(path, { clock: ctx.clock });
    try {
      return await clear(store, positionals.slice(1), values.project, io, ctx);
    } finally {
      store.close();
    }
  }
  if (positionals.length > 0) {
    io.stderr(`kiln slots: unexpected argument ${JSON.stringify(oneLine(positionals[0]!))}\n`);
    return 2;
  }
  let db;
  try {
    db = openReadOnly(path); // listing never migrates or changes the file
  } catch (e) {
    io.stderr(`kiln slots: ${oneLine(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
  try {
    const rows = quarantineOf(db, values.project);
    io.stdout(`kiln slots: ${rows.length} slot(s) in quarantine\n`);
    for (const q of rows) io.stdout(`  ${oneLine(q.projectId)} ${oneLine(q.slotId)}  ${ageOf(q.at, ctx.clock()).padStart(6)}  task ${oneLine(q.taskId === "" ? "unknown" : q.taskId)}  ${oneLine(q.error)}${q.leftover.length === 0 ? "" : `  left: ${q.leftover.map(oneLine).join(", ")}`}\n`);
    if (rows.length > 0) io.stdout("  clear one with: kiln slots clear <slot> --project <id> (stop the engine of the project first)\n");
    return 0;
  } finally {
    db.close();
  }
}

async function clear(store: Store, names: string[], project: string | undefined, io: Io, ctx: SlotsContext): Promise<number> {
  const [slot, extra] = names;
  if (project === undefined || !PROJECT_ID.test(project)) {
    io.stderr("kiln slots clear: --project <id> is required\n");
    return 2;
  }
  if (slot === undefined || extra !== undefined || !SLOT_NAME.test(slot)) {
    io.stderr(`kiln slots clear: ${JSON.stringify(oneLine(slot ?? ""))} is not a slot name: give exactly one name of the form s<N>, as \`kiln slots\` lists it\n`);
    return 2;
  }
  let lock;
  try {
    lock = lockProjectSlots(store, project);
  } catch (e) {
    if (e instanceof StoreError && e.code === "LOCK_HELD") {
      io.stderr(`kiln slots clear: an engine runs project ${oneLine(project)} (its pool holds the slots in memory): stop it first\n`);
      return 1;
    }
    throw e;
  }
  try {
    try {
      await (ctx.clear ?? clearQuarantinedSlot)({ store, projectId: project, lock, slotId: slot });
    } catch (e) {
      if (e instanceof SlotNotQuarantined) {
        io.stderr(`kiln slots clear: slot ${slot} of ${oneLine(project)} is not in quarantine\n`);
        return 1;
      }
      const why = e instanceof SlotDestroyError ? `still there: ${e.leftover.map(oneLine).join(", ")}` : e instanceof StoreError && e.code === "LOCK_LOST" ? "the project lock was lost, nothing was removed from the list" : `docker did not answer clearly (${oneLine(e instanceof Error ? e.message : String(e))})`;
      io.stderr(`kiln slots clear: slot ${slot} stays in quarantine: ${why}\n`);
      return 1;
    }
    io.stdout(`kiln slots: slot ${slot} of ${oneLine(project)} was removed by label and is free again\n`);
    return 0;
  } finally {
    unlockProjectSlots(store, lock);
  }
}
