import { ContractError } from "../../contract/errors.ts";
import type { GlobSet } from "../../guardrails/match.ts";
import { guardedInAnyForm } from "../../guardrails/match.ts";
import type { TreeEntry, TreeSource } from "../../guardrails/tree-source.ts";
import type { Finding } from "../types.ts";
import { guardLine, label } from "./line.ts";

export const MAX_TREE_ENTRIES = 100_000;
export const MAX_FILES_READ = 300;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_DEPTH = 8;
export const MAX_FINDINGS = 40;

const ALWAYS_SHOWN: ReadonlySet<string> = new Set(["guardrail_limit", "guardrail_unreadable", "guardrail_format_unread"]);

export type Item = { path: string; chain: readonly string[] };

export type Ctx = {
  source: TreeSource;
  files: Map<string, TreeEntry["kind"]>;
  sorted: string[];
  set: GlobSet;
  pkgs: Map<string, string>;
  scripts: Map<string, string>;
  pkgScripts: Map<string, Map<string, string>>;
  findings: Finding[];
  fixable: Set<Finding>;
  lines: Set<string>;
  keys: Set<string>;
  reported: Set<string>;
  foreignGuarded: Set<string>;
  covered: Set<string>;
  visited: Set<string>;
  queue: Item[];
  unread: Set<string>;
  kitFiles: Map<string, string>;
  reads: number;
  bytes: number;
  hidden: number;
  limitHit: boolean;
};

export function issue(level: Finding["level"], code: Finding["code"], message: string): Finding {
  return { level, code, message };
}

/** Adds a finding once. Past MAX_FINDINGS only a count is kept: the summary says so. */
export function push(ctx: Ctx, f: Finding): void {
  const key = `${f.code}|${f.message}`;
  if (ctx.keys.has(key)) return;
  ctx.keys.add(key);
  // The list of paths to guard is cut, never the notes that say a check could not finish.
  if (ctx.findings.length >= MAX_FINDINGS && !ALWAYS_SHOWN.has(f.code)) ctx.hidden++;
  else ctx.findings.push(f);
}

export function limit(ctx: Ctx, what: string): void {
  if (ctx.limitHit) return;
  ctx.limitHit = true;
  push(ctx, issue("error", "guardrail_limit", `${what}: some files that the grader config reads were not checked`));
}

/** True when the path is guarded, or lies inside a folder that a finding already asks to guard. Throws nothing: a path the matcher refuses is unguarded. */
export function isGuarded(ctx: Ctx, path: string): boolean {
  try {
    return guardedInAnyForm(ctx.set, path) !== undefined || isCovered(ctx, path);
  } catch (e) {
    if (e instanceof ContractError) return false;
    throw e;
  }
}

export function isCovered(ctx: Ctx, path: string): boolean {
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) if (ctx.covered.has(path.slice(0, i))) return true;
  return ctx.covered.has(path);
}

/** Folder test: the folder is guarded only when files and sub-folders that do not exist yet would be too. */
export function dirGuarded(ctx: Ctx, dir: string): boolean {
  return isCovered(ctx, dir) || (isGuarded(ctx, `${dir}/kiln-probe`) && isGuarded(ctx, `${dir}/kiln-probe-dir/kiln-probe`));
}

export function unguarded(ctx: Ctx, path: string, dir: boolean, from: string, why = ""): void {
  if (dir ? dirGuarded(ctx, path) : isGuarded(ctx, path)) return;
  if (ctx.reported.has(path)) return;
  ctx.reported.add(path);
  const line = guardLine(path, dir);
  const head = `${label(path)} is read by ${label(from)}, which the grader uses, and is not a guardrail path${why}`;
  if (line === undefined) {
    push(ctx, issue("error", "guardrail_unguarded", `${head}; its name cannot be written exactly as a line of .kiln/guardrail-paths: guard it by hand with a pattern`));
    return;
  }
  const f = issue("error", "guardrail_unguarded", `${head}: add this line to .kiln/guardrail-paths: ${line}`);
  push(ctx, f);
  ctx.fixable.add(f);
  ctx.lines.add(line);
  if (dir) ctx.covered.add(path);
}

/** Reads one file of the tree within the bounds. Every refusal is a finding. */
export async function readText(ctx: Ctx, path: string): Promise<string | undefined> {
  if (ctx.reads >= MAX_FILES_READ || ctx.bytes >= MAX_TOTAL_BYTES) {
    limit(ctx, `more than ${MAX_FILES_READ} files or ${MAX_TOTAL_BYTES} bytes were needed`);
    return undefined;
  }
  ctx.reads++;
  try {
    const buf = await ctx.source.read(path);
    if (buf === undefined) {
      push(ctx, issue("error", "guardrail_unreadable", `${label(path)} is not a regular file of the base commit`));
      return undefined;
    }
    if (buf.length > MAX_FILE_BYTES) {
      push(ctx, issue("error", "guardrail_limit", `${label(path)} is over ${MAX_FILE_BYTES} bytes: it was not read`));
      return undefined;
    }
    ctx.bytes += buf.length;
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch (e) {
    const why = e instanceof TypeError ? "it is not valid UTF-8" : "it could not be read";
    push(ctx, issue("error", "guardrail_unreadable", `${label(path)}: ${why}`));
    return undefined;
  }
}
