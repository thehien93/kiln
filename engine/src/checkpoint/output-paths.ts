import { sanitize } from "../context/index.ts";
import { CheckpointError } from "./errors.ts";
import type { IndexEntry } from "./restore.ts";

/** What a checkpoint left out: how many new files under the output paths, and the first few, cleaned. */
export interface Omitted {
  count: number;
  paths: string[];
}

export const MAX_OMITTED_LISTED = 20;
const MAX_PATH_CHARS = 200;

/**
 * `workspace.writable_paths` of the BASE project file as exact git paths in the form of the index listing (Latin-1 of the UTF-8
 * bytes). Literal: no glob, no `!`, no `#`, backslash and spaces count. Anything that is not a plain relative path throws: a path that could name
 * the whole tree or leave it must never turn into "leave everything out".
 */
export function outputPrefixes(paths: readonly string[]): string[] {
  return paths.map((raw) => {
    const p = raw.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    const bad = p === "" || p.startsWith("/") || p.includes("\0") || p.split("/").some((s) => s === "" || s === "." || s === "..");
    if (bad) throw new CheckpointError("BAD_REQUEST", `an output path must be a plain relative path: ${JSON.stringify(sanitize(raw).slice(0, 80))}`);
    return Buffer.from(p, "utf8").toString("latin1");
  });
}

const under = (prefixes: readonly string[], path: string): boolean => prefixes.some((p) => path === p || path.startsWith(`${p}/`));

/** An untracked file that a checkpoint would not add: it lies under an output path. (The parent's own files are never untracked.) */
export const isOutputPath = under;

/**
 * The index after `add -A` without the NEW entries under an output path. An entry the parent tracks stays, whatever changed in it
 * (a change or a deletion is committed as before). This works on exact paths of the index, so no ignore file of the repository
 * (`!coverage/` outranks `info/exclude`) can bring the output back.
 */
export function dropNewOutput(index: readonly IndexEntry[], parent: readonly IndexEntry[], prefixes: readonly string[]): { kept: IndexEntry[]; dropped: string[] } {
  if (prefixes.length === 0) return { kept: [...index], dropped: [] };
  const tracked = new Set(parent.map((e) => e.path));
  const kept: IndexEntry[] = [];
  const dropped: string[] = [];
  for (const e of index) {
    if (under(prefixes, e.path) && !tracked.has(e.path)) dropped.push(e.path);
    else kept.push(e);
  }
  return { kept, dropped };
}

/** The record for the event: the count and a bounded list, each path decoded, cleaned and cut. */
export function summariseOmitted(dropped: readonly string[]): Omitted {
  const paths = [...dropped].sort().slice(0, MAX_OMITTED_LISTED).map((p) => sanitize(Buffer.from(p, "latin1").toString("utf8")).slice(0, MAX_PATH_CHARS));
  return { count: dropped.length, paths };
}
