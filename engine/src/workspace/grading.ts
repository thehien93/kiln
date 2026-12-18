import { DB_ALIAS } from "./db.ts";
import type { RunDatabase } from "./db.ts";
import { InvalidSpecError } from "./errors.ts";
import { APP_ALIAS } from "./ports.ts";
import { proxyEnv } from "./slot.ts";
import type { Slot } from "./slot.ts";

/**
 * The explicit env of the container that runs the graded app: the evaluator's port (a different lane
 * from the runner's), the fresh database and the proxy variables with NO_PROXY listing the db and app
 * aliases. Merge it over the env you pass to createContainer; never over process.env.
 */
export function gradingEnv(slot: Slot, db: RunDatabase): Record<string, string> {
  const port = slot.graderPorts["app"];
  if (port === undefined) throw new InvalidSpecError(`slot ${slot.key} has no "app" port; pass ports: { app: <base> } and slotIndex to createSlot`);
  return { ...proxyEnv([DB_ALIAS, APP_ALIAS]), PORT: String(port), DATABASE_URL: db.url };
}
