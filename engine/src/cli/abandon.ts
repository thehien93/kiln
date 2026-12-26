import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { abandonTask } from "../resume/act.ts";
import { makeRedactor } from "../adapters/agent/index.ts";
import { oneLine } from "../run/switches.ts";
import type { CliContext } from "./commands.ts";
import { doerOf, homeOf, limitsOf, openStore, shown, taskIdOf, withActLock } from "./task-act.ts";

export const ABANDON_USAGE = `  abandon <task> [--home <dir>]   Give up a BLOCKED task (by its id as \`kiln status\` prints it, or by its task.yaml): it ends CANCELLED; its open
                            pull request is closed with the reason by \`kiln start\`, the branch stays. A task that is not blocked is refused`;

/** `kiln abandon <task>`: the state table's row `abandon`; closing the PR and releasing the slot are the duties that already look at CANCELLED. */
export async function abandonCommand(args: string[], io: Io, ctx: CliContext): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { home: { type: "string" } } });
  const [target, extra] = positionals;
  if (target === undefined || extra !== undefined) {
    io.stderr("kiln abandon: expected exactly one task (its id, or its task.yaml)\n");
    return 2;
  }
  const id = taskIdOf(target);
  const store = openStore(homeOf(values.home, ctx.env), ctx.clock);
  if (typeof store === "string") {
    io.stderr(`kiln abandon: ${store}\n`);
    return 1;
  }
  try {
    const redact = makeRedactor(Object.fromEntries(Object.entries(ctx.env).filter(([k, v]) => v !== undefined && /KEY|TOKEN|SECRET/.test(k)) as [string, string][]));
    const out = await withActLock(store, id, ctx.act ?? {}, async (lock) => abandonTask({ store, taskId: id, lock, limits: limitsOf(undefined), redact, by: doerOf(ctx.env) }));
    if ("locked" in out) {
      io.stderr(`kiln abandon: ${out.locked}\n`);
      return 1;
    }
    if (out.kind === "refused") {
      io.stderr(`kiln abandon: ${shown(out.message, redact)}\n`);
      return 1;
    }
    io.stdout(`kiln: abandoned ${oneLine(id)}: the task is ${out.to}; the open pull request is closed with the reason, and the slot released, by \`kiln start\` (the branch stays)\n`);
    return 0;
  } finally {
    store.close();
  }
}
