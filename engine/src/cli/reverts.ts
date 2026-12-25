import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { oneLine } from "../run/switches.ts";
import { Store, StoreError, clearBaseCursor, clearPendingReverts, listAllPendingReverts, pendingCapReached } from "../store/index.ts";
import { describeSkip } from "../reconciler/base-source.ts";
import type { ReadContext } from "./status.ts";
import { homeFor } from "./status.ts";

export const REVERTS_USAGE = `  reverts [--project <id>] [--home <dir>]   List the reverts the reconciler could not match, and whether the list is full
  reverts clear (<target>... | --all) --project <id> [--home <dir>]   Mark them as looked at; lifts the cap when fewer than 1000 rows remain
  reverts reset-cursor --project <id> [--base <branch>] [--yes] [--home <dir>]   Shows what the next read of the base branch would skip; with --yes the cursor moves to the tip. Only when a notice says the read cannot move
  Note: the engine reads the base branch for reverts from the commit it first saw (a notice says which); a revert that landed before that is not seen.`;

const ageOf = (at: string, now: Date): string => {
  const min = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / 60_000));
  return min < 120 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} d`;
};

/** A row as a person reads it. Targets are validated hex and numbers; the text still goes through oneLine (sanitized, one line, cut). */
function describe(target: string): string {
  const commit = /^commit:([0-9a-f]{40}):(\d+)$/.exec(target);
  if (commit) return `commit ${commit[1]} names ${commit[2]} shas, a person must look`;
  return oneLine(target.replace(":", " "));
}

/** `kiln reverts`: list; `kiln reverts clear`: the only way out of a full list. Writes take the lock `reverts:<project>`. */
export async function revertsCommand(args: string[], io: Io, ctx: ReadContext, defaultHome: string): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" }, home: { type: "string" }, all: { type: "boolean" }, base: { type: "string" }, yes: { type: "boolean" } } });
  const home = homeFor(values.home, ctx, defaultHome);
  const path = join(home, "kiln.sqlite");
  if (!existsSync(path)) {
    io.stderr(`kiln reverts: no database at ${oneLine(path)}: nothing has run in this home\n`);
    return 1;
  }
  const store = Store.open(path, { clock: ctx.clock });
  try {
    if (positionals[0] === "clear") return clear(store, positionals.slice(1), values, io, ctx);
    if (positionals[0] === "reset-cursor") return await resetCursor(store, { project: values.project, base: values.base ?? "main", yes: values.yes === true, home }, io, ctx);
    if (positionals.length > 0) {
      io.stderr(`kiln reverts: unexpected argument ${JSON.stringify(positionals[0]!.slice(0, 40))}\n`);
      return 2;
    }
    const rows = listAllPendingReverts(store, values.project);
    const projects = [...new Set(rows.map((r) => r.project))];
    io.stdout(`kiln reverts: ${rows.length} row(s)\n`);
    for (const r of rows) io.stdout(`  ${oneLine(r.project)}  ${ageOf(r.seenAt, ctx.clock()).padStart(6)}  ${r.reportedAt === null ? "new     " : "reported"}  ${describe(r.target)}\n`);
    for (const p of values.project === undefined ? projects : [values.project]) {
      if (pendingCapReached(store, p)) io.stdout(`  project ${oneLine(p)}: the list is FULL, tasks with dependencies wait until a person runs: kiln reverts clear --project ${oneLine(p)} --all\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

/** What an argument of `kiln reverts clear` may look like: a sha (7 to 40 hex) or a target as the store writes it. Anything else is a mistake, not "nothing to clear". */
const TARGET_ARG = /^(?:[0-9a-f]{7,40}|(?:sha|commit):[0-9a-f]{40}(?::\d+)?|pr:\d+)$/;

const commitOf = (target: string): string => target.replace(/^[a-z]+:/, "");

/**
 * `kiln reverts clear <commit>`: an argument names a row by its whole target, or by the START of a commit sha (7 or more hex
 * characters). A prefix that fits several different commits is refused, never guessed; one commit with several rows clears them all.
 */
function chosen(store: Store, project: string, args: string[]): { targets: string[] } | { ambiguous: string; commits: string[] } {
  const rows = listAllPendingReverts(store, project).map((r) => r.target);
  const picked = new Set<string>();
  for (const a of args) {
    const prefix = /^[0-9a-f]{7,40}$/.test(a);
    const hits = rows.filter((t) => t === a || (prefix && commitOf(t).startsWith(a)));
    const commits = [...new Set(hits.map(commitOf))];
    if (prefix && commits.length > 1) return { ambiguous: a, commits };
    for (const t of hits) picked.add(t);
  }
  return { targets: [...picked] };
}

function clear(store: Store, targets: string[], values: { project?: string | undefined; all?: boolean | undefined }, io: Io, ctx: ReadContext): number {
  if (values.project === undefined) {
    io.stderr("kiln reverts clear: --project <id> is required\n");
    return 2;
  }
  if (values.all !== true && targets.length === 0) {
    io.stderr("kiln reverts clear: name the targets (as `kiln reverts` shows them) or pass --all\n");
    return 2;
  }
  const badArg = targets.find((t) => !TARGET_ARG.test(t));
  if (badArg !== undefined) {
    io.stderr(`kiln reverts clear: ${JSON.stringify(oneLine(badArg))} is not a commit sha (7 to 40 hex characters) or a target as \`kiln reverts\` lists it\n`);
    return 2;
  }
  const by = oneLine(ctx.env["KILN_USER"] ?? ctx.env["USER"] ?? "unknown");
  let lock;
  try {
    lock = store.acquireTaskLock(`reverts:${values.project}`);
  } catch (e) {
    if (e instanceof StoreError && e.code === "LOCK_HELD") {
      io.stderr("kiln reverts clear: another `kiln reverts clear` is running for this project; try again in a moment\n");
      return 1;
    }
    throw e;
  }
  try {
    const found = values.all === true ? undefined : chosen(store, values.project, targets);
    if (found !== undefined && "ambiguous" in found) {
      io.stderr(`kiln reverts clear: ${JSON.stringify(oneLine(found.ambiguous))} fits ${found.commits.length} different commits, nothing was cleared; give more characters:\n${found.commits.map((c) => `  ${oneLine(c)}\n`).join("")}`);
      return 1;
    }
    const picked = found === undefined ? "all" : found.targets;
    if (picked !== "all" && picked.length === 0) {
      io.stderr(`kiln reverts clear: no row holds ${targets.map((t) => JSON.stringify(oneLine(t))).join(", ")} for project ${oneLine(values.project)}: nothing was cleared\n`);
      return 1;
    }
    const out = clearPendingReverts(store, values.project, picked, by);
    if (out.cleared === 0) {
      io.stdout(`kiln reverts: nothing to clear for project ${oneLine(values.project)}${out.capLifted ? "; the cap was lifted" : ""}\n`);
      return 0;
    }
    io.stdout(`kiln reverts: cleared ${out.cleared} row(s) of project ${oneLine(values.project)} by ${by} at ${ctx.clock().toISOString()}; ${out.remaining} remain; ${out.capLifted ? "the cap is lifted: dependent tasks are claimed at the next tick" : "the cap is not set or rows remain above the limit"}\n`);
    return 0;
  } finally {
    store.releaseTaskLock(lock);
  }
}

/**
 * `kiln reverts reset-cursor`: the only way out of a base read that cannot move. It skips the commits between the old cursor and
 * the tip, so without `--yes` it only says what it would skip. With `--yes` it moves under the lock and records who and when.
 */
async function resetCursor(store: Store, o: { project: string | undefined; base: string; yes: boolean; home: string }, io: Io, ctx: ReadContext): Promise<number> {
  if (o.project === undefined) {
    io.stderr("kiln reverts reset-cursor: --project <id> is required\n");
    return 2;
  }
  const name = oneLine(o.project);
  const report = await describeSkip(store, o.project, join(o.home, "projects", o.project, "repos", "mirror.git"), o.base);
  if (report.from === null) {
    io.stdout(`kiln reverts: project ${name} has no cursor; nothing to reset\n`);
    return 0;
  }
  const what = `cursor ${report.from} -> tip ${report.to}: ${report.commits} commit(s) would not be read, ${report.reverts} of them look like reverts`;
  if (!o.yes) {
    io.stdout(`kiln reverts: project ${name}: ${what}. Nothing was changed; run again with --yes to do it\n`);
    return 0;
  }
  const by = oneLine(ctx.env["KILN_USER"] ?? ctx.env["USER"] ?? "unknown");
  let lock;
  try {
    lock = store.acquireTaskLock(`reverts:${o.project}`);
  } catch (e) {
    if (e instanceof StoreError && e.code === "LOCK_HELD") {
      io.stderr("kiln reverts reset-cursor: another `kiln reverts` command is running for this project; try again in a moment\n");
      return 1;
    }
    throw e;
  }
  try {
    clearBaseCursor(store, o.project, by);
  } finally {
    store.releaseTaskLock(lock);
  }
  io.stdout(`kiln reverts: project ${name}: ${what}. Reset by ${by} at ${ctx.clock().toISOString()}; the next tick starts at the tip\n`);
  return 0;
}
