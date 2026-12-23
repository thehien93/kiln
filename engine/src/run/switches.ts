import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Kill switches are flag files under `$KILN_HOME/kill-switch/` (spec 7.2: "file cờ, engine kiểm tra mỗi tick").
 * Every file records its source, so `kiln resume` removes only the ones `kiln pause` wrote and leaves any other
 * switch (a circuit breaker, a budget stop) in place. A flag the engine cannot read counts as set.
 */
export const PAUSE_SOURCE = "kiln pause";
const DIR = "kill-switch";
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type SwitchInfo = { name: string; source: string; at: string; /** Who set it (`KILN_USER` or `USER`); `unknown` when the flag has no such field. Optional only so older code that builds a SwitchInfo still compiles; listSwitches always sets it. */ by?: string };

/** A project is known to this home when a run has made its directory (`projects/<id>`). */
export function projectExists(home: string, project: string): boolean {
  pauseName(project);
  try {
    return statSync(join(home, "projects", project)).isDirectory();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw e;
  }
}

const cleanBy = (by: string): string => by.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "?").slice(0, 64) || "unknown";

function dirOf(home: string): string {
  return join(home, DIR);
}

/** `pause` for everything, `pause.<project>` for one project. */
export function pauseName(project?: string): string {
  if (project === undefined) return "pause";
  if (!SAFE.test(project)) throw new Error(`project id is not a safe file name: ${JSON.stringify(project)}`);
  return `pause.${project}`;
}

function writeFlag(home: string, name: string, source: string, at: Date, by: string): void {
  mkdirSync(dirOf(home), { recursive: true, mode: 0o700 });
  const tmp = join(dirOf(home), `.${name}.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ source, at: at.toISOString(), by: cleanBy(by) })}\n`, { mode: 0o600 });
  renameSync(tmp, join(dirOf(home), name));
}

export function pause(home: string, project: string | undefined, at: Date, by = "unknown"): string {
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
      return { name, source: typeof j.source === "string" ? j.source : "unknown", at: typeof j.at === "string" ? j.at : "", by: typeof j.by === "string" ? j.by : "unknown" };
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
