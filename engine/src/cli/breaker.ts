import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { BREAKER_THRESHOLD, breakerResetEvent, projectBreaker } from "../recovery/index.ts";
import { oneLine } from "../run/switches.ts";
import { openReadOnly } from "../metrics/index.ts";
import { Store, listTasks } from "../store/index.ts";
import { eventsOf } from "./readonly.ts";
import type { ReadContext } from "./status.ts";
import { homeFor } from "./status.ts";

export const BREAKER_USAGE = `  breaker [--project <id>] [--home <dir>]   Show whether the circuit breaker stopped the dispatch of a project
  breaker reset --project <id> [--home <dir>]   A person resets it (a \`human.intervention\` of kind breaker_reset); dispatch goes on at the next poll`;

/** `kiln breaker`: the only way out of an open breaker, as the message of `kiln status` says. */
export function breakerCommand(args: string[], io: Io, ctx: ReadContext, defaultHome: string): number {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" }, home: { type: "string" } } });
  const path = join(homeFor(values.home, ctx, defaultHome), "kiln.sqlite");
  if (!existsSync(path)) {
    io.stderr(`kiln breaker: no database at ${oneLine(path)}: nothing has run in this home\n`);
    return 1;
  }
  const reset = positionals[0] === "reset";
  if (positionals.length > (reset ? 1 : 0)) {
    io.stderr(`kiln breaker: unexpected argument ${JSON.stringify(oneLine(positionals[reset ? 1 : 0]!))}\n`);
    return 2;
  }
  if (values.project === undefined) {
    io.stderr("kiln breaker: --project <id> is required\n");
    return 2;
  }
  const project = values.project;
  if (!reset) return show(path, project, io);
  const store = Store.open(path, { clock: ctx.clock });
  try {
    const tasks = listTasks(store).filter((t) => t.project === project);
    if (tasks.length === 0) {
      io.stderr(`kiln breaker: project ${oneLine(project)} has no task in this home\n`);
      return 1;
    }
    const before = projectBreaker(store, project);
    if (before.status === "closed") {
      io.stdout(`kiln breaker: the breaker of project ${oneLine(project)} is closed: nothing to reset, nothing was written\n`);
      return 0;
    }
    const by = oneLine(ctx.env["KILN_USER"] ?? ctx.env["USER"] ?? "unknown");
    const e = breakerResetEvent(by);
    store.appendEvent({ taskId: tasks[0]!.id, type: e.type, payload: e.payload });
    const after = projectBreaker(store, project);
    io.stdout(`kiln breaker: reset for project ${oneLine(project)} by ${by} at ${ctx.clock().toISOString()}; it was ${before.status}, it is ${after.status}\n`);
    return 0;
  } finally {
    store.close();
  }
}

/** Read only: showing the breaker never migrates or changes the database. */
function show(path: string, project: string, io: Io): number {
  let db;
  try {
    db = openReadOnly(path);
  } catch (e) {
    io.stderr(`kiln breaker: ${oneLine(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
  try {
    if (db.prepare("SELECT 1 FROM tasks WHERE project = ? LIMIT 1").get(project) === undefined) {
      io.stderr(`kiln breaker: project ${oneLine(project)} has no task in this home\n`);
      return 1;
    }
    const b = projectBreaker(eventsOf(db), project);
    io.stdout(b.status === "closed" ? `kiln breaker: closed for project ${oneLine(project)}\n` : `kiln breaker: ${b.status} for project ${oneLine(project)}: ${oneLine(b.notice)}\n  reset it with: kiln breaker reset --project ${oneLine(project)} (after you looked at the blocked tasks; ${BREAKER_THRESHOLD} blocks of one class open it)\n`);
    return 0;
  } finally {
    db.close();
  }
}
