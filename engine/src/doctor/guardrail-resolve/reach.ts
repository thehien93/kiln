import { builtinModules } from "node:module";
import { posix } from "node:path";
import { packageCandidates } from "./config-refs.ts";
import type { Ctx, Item } from "./context.ts";
import { MAX_DEPTH, MAX_FILES_READ, isCovered, issue, limit, push, unguarded } from "./context.ts";
import { label } from "./line.ts";

const BUILTINS = new Set(builtinModules);
const EXTS = [".js", ".cjs", ".mjs", ".jsx", ".ts", ".cts", ".mts", ".tsx", ".json"];
const SWAPS: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
const SCRIPT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const CONFIG_RE = /\.(?:json[c5]?|ya?ml)$/i;
const UNREAD_RE = /\.(?:toml|ini|cfg|xml|neon|php|py|rb)$/i;

export type Kind = "js" | "config" | "shell" | "unread";

/** How a file is read. A name with no extension is read as shell only when it sits in a scripts folder or is a make file, or is a dot-file config. */
export function classify(path: string): Kind | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (SCRIPT_RE.test(name)) return "js";
  if (CONFIG_RE.test(name)) return "config";
  if (name.startsWith(".") && /rc$/.test(name)) return "config";
  if (UNREAD_RE.test(name)) return "unread";
  if (/^(?:Makefile|GNUmakefile|makefile)$/.test(name) || /\.mk$/.test(name) || /\.(?:sh|bash|zsh)$/.test(name)) return "shell";
  if (!name.includes(".") && /(?:^|\/)scripts\//.test(path)) return "shell";
  return undefined;
}

export function filesUnder(ctx: Ctx, dir: string): string[] {
  const prefix = `${dir}/`;
  let lo = 0;
  let hi = ctx.sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ctx.sorted[mid] as string) < prefix) lo = mid + 1;
    else hi = mid;
  }
  const out: string[] = [];
  for (let i = lo; i < ctx.sorted.length && (ctx.sorted[i] as string).startsWith(prefix) && out.length < MAX_FILES_READ; i++) out.push(ctx.sorted[i] as string);
  return out;
}

export function enqueue(ctx: Ctx, path: string, from: Item): void {
  if (ctx.visited.has(path) || ctx.files.get(path) !== "file" || classify(path) === undefined) return;
  if (from.chain.length >= MAX_DEPTH) {
    limit(ctx, `imports are nested more than ${MAX_DEPTH} levels deep`);
    return;
  }
  ctx.visited.add(path);
  ctx.queue.push({ path, chain: [...from.chain, from.path] });
}

function brokenAncestor(ctx: Ctx, path: string): string | undefined {
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    const kind = ctx.files.get(path.slice(0, i));
    if (kind === "symlink" || kind === "submodule") return `${path.slice(0, i)} is a ${kind}`;
  }
  return undefined;
}

export function reachFile(ctx: Ctx, path: string, from: Item): void {
  const kind = ctx.files.get(path);
  if (kind !== "file") {
    const why = brokenAncestor(ctx, path) ?? (kind === undefined ? "it is not in the base commit" : `it is a ${kind}, which is never followed`);
    push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} reads ${label(path)}, which cannot be followed: ${label(why)}`));
    return;
  }
  unguarded(ctx, path, false, from.path);
  if (from.path === path || from.chain.includes(path)) {
    push(ctx, issue("warn", "guardrail_cycle", `${label(path)} imports itself through ${label(from.path)}: each file in the cycle is checked once`));
  }
  enqueue(ctx, path, from);
}

export function reachDir(ctx: Ctx, dir: string, from: Item): void {
  if (dir === "") {
    push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} reads a package at the repository root, which cannot be guarded as a folder: guard the files it uses by hand`));
    return;
  }
  const brokenWhy = brokenAncestor(ctx, dir);
  if (brokenWhy !== undefined || ctx.files.get(dir) !== undefined) {
    push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} reads ${label(dir)}, which cannot be followed: ${label(brokenWhy ?? `it is a ${ctx.files.get(dir)}, not a folder`)}`));
    return;
  }
  const inside = filesUnder(ctx, dir);
  if (inside.length === 0) {
    push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} reads ${label(dir)}, which has no files in the base commit`));
    return;
  }
  unguarded(ctx, dir, true, from.path);
  if (isCovered(ctx, dir)) for (const f of inside) enqueue(ctx, f, from);
}

function probe(ctx: Ctx, joined: string): { file: string } | { dir: string } | undefined {
  if (ctx.files.has(joined)) return { file: joined };
  const ext = /\.[a-z]+$/.exec(joined)?.[0] ?? "";
  const swaps = (SWAPS[ext] ?? []).map((e) => `${joined.slice(0, joined.length - ext.length)}${e}`);
  for (const c of [...swaps, ...EXTS.map((e) => `${joined}${e}`), ...EXTS.map((e) => `${joined}/index${e}`)]) if (ctx.files.get(c) === "file") return { file: c };
  return filesUnder(ctx, joined).length > 0 ? { dir: joined } : undefined;
}

function joinInside(dir: string, spec: string): string | undefined {
  const j = posix.normalize(posix.join(dir === "" ? "." : dir, spec));
  if (j === ".." || j.startsWith("../") || j.startsWith("/")) return undefined;
  return j === "." ? "" : j;
}

const isRelative = (s: string): boolean => s === "." || s === ".." || s.startsWith("./") || s.startsWith("../");

function reachBare(ctx: Ctx, spec: string, from: Item): boolean {
  for (const name of packageCandidates(spec)) {
    const dir = ctx.pkgs.get(name);
    if (dir !== undefined) {
      reachDir(ctx, dir, from);
      return true;
    }
  }
  return false;
}

/** An import or require of a source file. A relative name that cannot be found is a finding; a bare name that is no package of the repo is external (the lockfile pins it). */
export function resolveSpecifier(ctx: Ctx, from: Item, spec: string): void {
  if (spec.startsWith("node:") || BUILTINS.has(spec) || BUILTINS.has(spec.split("/")[0] as string)) return;
  if (spec.startsWith("#")) {
    push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} imports ${label(spec)} through the package imports map, which is not followed: guard its targets by hand`));
  } else if (isRelative(spec)) {
    const joined = joinInside(from.path.includes("/") ? from.path.slice(0, from.path.lastIndexOf("/")) : "", spec);
    const hit = joined === undefined ? undefined : probe(ctx, joined);
    if (joined === undefined) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} imports ${label(spec)}, which leaves the repository`));
    else if (hit === undefined) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} imports ${label(spec)}, which is not in the base commit`));
    else if ("file" in hit) reachFile(ctx, hit.file, from);
    else reachDir(ctx, hit.dir, from);
  } else if (!spec.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(spec)) reachBare(ctx, spec, from);
}

/** A string in a config or a source file that may name a repo file or package. Only what exists is followed: a string is not an import, so a missing one is no finding. */
export function resolveString(ctx: Ctx, from: Item, s: string): void {
  if (s.length === 0 || s.length > 300 || /[\u0000-\u001f]/.test(s)) return;
  if (isRelative(s)) {
    const joined = joinInside(from.path.includes("/") ? from.path.slice(0, from.path.lastIndexOf("/")) : "", s);
    const hit = joined === undefined ? undefined : probe(ctx, joined);
    if (hit === undefined) return;
    if ("file" in hit) reachFile(ctx, hit.file, from);
    else reachDir(ctx, hit.dir, from);
  } else if (!s.includes(" ") && !s.startsWith("/")) reachBare(ctx, s, from);
}
