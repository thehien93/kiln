import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { sanitize } from "../context/fence.ts";

/**
 * Kill switches are flag files under `$KILN_HOME/kill-switch/` (spec 7.2: "file cờ, engine kiểm tra mỗi tick").
 * Every file records its source, so `kiln resume` removes only the ones `kiln pause` wrote and leaves any other
 * switch (a circuit breaker, a budget stop) in place. A flag the engine cannot read counts as set.
 */
export const PAUSE_SOURCE = "kiln pause";
const DIR = "kill-switch";
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type SwitchInfo = { name: string; source: string; at: string; /** Who set it (`KILN_USER` or `USER`); `unknown` when the flag has none. */ by: string };

/** A person's name as one short line: the shared `sanitize` (terminal escapes, control, bidi, zero-width), line ends to spaces, 64 characters. */
export const oneLine = (text: string): string => sanitize(text).replaceAll("\n", " ").slice(0, 64) || "unknown";

/** A project this home has a directory for: a run has started in it (`projects/<id>`). */
export function projectExists(home: string, project: string): boolean {
  pauseName(project);
  try {
    return statSync(join(home, "projects", project)).isDirectory();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw e;
  }
}

function dirOf(home: string): string {
  return join(home, DIR);
}

/** `pause` for everything, `pause.<project>` for one project. */
export function pauseName(project?: string): string {
  if (project === undefined) return "pause";
  if (!SAFE.test(project)) throw new Error(`project id is not a safe file name: ${JSON.stringify(project)}`);
  return `pause.${project}`;
}

/** Written to a temp file with a name of its own, flushed, then renamed: a reader sees the whole flag or none, also after a crash. */
function writeFlag(home: string, name: string, source: string, at: Date, by: string): void {
  mkdirSync(dirOf(home), { recursive: true, mode: 0o700 });
  const tmp = join(dirOf(home), `.${name}.${randomUUID()}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ source, at: at.toISOString(), by: oneLine(by) })}\n`);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, join(dirOf(home), name));
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  const dir = openSync(dirOf(home), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function pause(home: string, project: string | undefined, at: Date, by: string): string {
  const name = pauseName(project);
  writeFlag(home, name, PAUSE_SOURCE, at, by);
  return name;
}

export function listSwitches(home: string): SwitchInfo[] {
  let names: string[];
  try {
    names = readdirSync(dirOf(home));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return names.filter((n) => SAFE.test(n)).sort().map((name) => {
    try {
      const j = JSON.parse(readFileSync(join(dirOf(home), name), "utf8")) as { source?: unknown; at?: unknown; by?: unknown };
      return { name, source: typeof j.source === "string" ? j.source : "unknown", at: typeof j.at === "string" ? j.at : "", by: typeof j.by === "string" ? oneLine(j.by) : "unknown" };
    } catch {
      return { name, source: "unreadable", at: "", by: "unknown" };
    }
  });
}

/** Removes the switches `kiln pause` wrote (all, or one project's). Returns the names removed. */
export function resume(home: string, project?: string): string[] {
  const want = project === undefined ? undefined : pauseName(project);
  const removed: string[] = [];
  for (const s of listSwitches(home)) {
    if (s.source !== PAUSE_SOURCE || (want !== undefined && s.name !== want)) continue;
    rmSync(join(dirOf(home), s.name), { force: true });
    removed.push(s.name);
  }
  return removed;
}

/** The switch that stops this project's next spawn, or undefined. A switch of another project does not count. */
export function activeSwitch(home: string, project: string): SwitchInfo | undefined {
  return listSwitches(home).find((s) => !s.name.startsWith("pause.") || s.name === `pause.${project}`);
}
