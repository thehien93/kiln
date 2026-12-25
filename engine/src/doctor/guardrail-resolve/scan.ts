import { analyzeSource, decodeJsString } from "../../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { tokenize } from "../../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { commandsOf, expandScriptDir, makefileCommands, refsOfArgv, wordsOf } from "./commands.ts";
import { configNames, parseConfig } from "./config-refs.ts";
import type { Ctx, Item } from "./context.ts";
import { MAX_FILE_BYTES, dirGuarded, issue, push, readText, unguarded } from "./context.ts";
import { label } from "./line.ts";
import { posix } from "node:path";
import { classify, filesUnder, reachFile, resolveSpecifier, resolveString } from "./reach.ts";

export const CHECKS_FILE = ".kiln/checks.json";
const MAX_SCRIPT_DEPTH = 4;

const PROGRAM_RE = /\.(?:py|rb|php|pl|pm|lua|rs|go|java|kt|swift|r|jl|ps1|bat|cmd|exe|bin|so)$/i;

/** A file that a command runs and that the doctor cannot read (another language, a binary, an unknown type). Its folder is what gets guarded. */
function runsUnreadable(path: string): boolean {
  const kind = classify(path);
  return kind === undefined ? !/\.(?:md|txt|map|css|html?)$/i.test(path) : PROGRAM_RE.test(path);
}

function reachRun(ctx: Ctx, path: string, from: Item): void {
  if (ctx.files.get(path) !== "file" || !runsUnreadable(path)) return reachFile(ctx, path, from);
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  if (dir === "") {
    push(ctx, issue("error", "guardrail_unresolved", `${label(path)} is run by ${label(from.path)} and is program code that the doctor cannot follow, in the repository root: move it into a folder of its own so that the folder can be guarded`));
  } else if (dirGuarded(ctx, dir)) ctx.foreignGuarded.add(path);
  else unguarded(ctx, dir, true, from.path, `: it holds ${label(path)}, program code that the doctor cannot follow, so the whole folder must be guarded`);
}

const MAX_BASES = 20;

const joinIn = (base: string, p: string): string | undefined => {
  const j = posix.normalize(base === "" ? p : `${base}/${p}`);
  return j === ".." || j.startsWith("../") || j.startsWith("/") ? undefined : j === "." ? "" : j;
};
const isFolder = (ctx: Ctx, p: string): boolean => p !== "" && !ctx.files.has(p) && filesUnder(ctx, p).length > 0;

/** The folders a script can run in: the ones given, plus every literal folder that a `cd` or `pushd` in the text goes to (for the whole text, so an order that the text does not show is covered). */
export function basesOf(ctx: Ctx, commands: readonly (readonly string[])[], start: readonly string[]): string[] {
  const set = new Set(start.filter((b) => b !== ""));
  for (const argv of commands) {
    for (const target of refsOfArgv(argv).chdirs) {
      for (const b of ["", ...set]) {
        const p = joinIn(b, target);
        if (p !== undefined && isFolder(ctx, p) && set.size < MAX_BASES) set.add(p);
      }
    }
  }
  return [...set];
}

async function packageScripts(ctx: Ctx, dir: string): Promise<Map<string, string>> {
  if (dir === "") return ctx.scripts;
  const cached = ctx.pkgScripts.get(dir);
  if (cached !== undefined) return cached;
  const out = new Map<string, string>();
  ctx.pkgScripts.set(dir, out);
  const path = `${dir}/package.json`;
  const text = ctx.files.get(path) === "file" ? await readText(ctx, path) : undefined;
  if (text === undefined) return out;
  try {
    const scripts = (parseConfig(path, text, MAX_FILE_BYTES) as { scripts?: unknown } | null)?.scripts;
    for (const [k, v] of Object.entries(typeof scripts === "object" && scripts !== null ? scripts : {})) if (typeof v === "string") out.set(k, v);
  } catch {
    push(ctx, issue("error", "guardrail_unresolved", `${label(path)} could not be parsed, so its scripts were not followed`));
  }
  return out;
}

const MAKE_NAMES = ["GNUmakefile", "makefile", "Makefile"];

/** What runs from one command: repo files are reached, scripts are followed, what the text cannot decide is an error. `bases`: the folders (besides the repo root) in which a path of this command is looked up. */
export async function followCommand(ctx: Ctx, argv: readonly string[], from: Item, strict: boolean, depth = 0, seen: ReadonlySet<string> = new Set(), bases: readonly string[] = []): Promise<void> {
  const refs = refsOfArgv(argv);
  const files = [...refs.files];
  if (refs.folder?.tool === "make" && files.length === 0) {
    const make = MAKE_NAMES.map((n) => `${(refs.folder as { dir: string }).dir}/${n}`).find((p) => ctx.files.has(p));
    if (make !== undefined) files.push({ path: make, required: false });
  }
  for (const f of files) {
    if (f.path.startsWith("../") || f.path.startsWith("/") || f.path.startsWith("node_modules/")) continue;
    const lookup = refs.folder?.tool === "pm" ? [...bases, refs.folder.dir] : bases;
    const candidates = new Set(["", ...lookup].map((b) => joinIn(b, f.path)).filter((c): c is string => c !== undefined && ctx.files.has(c)));
    for (const c of candidates) if (c !== from.path) reachRun(ctx, c, from);
    if (candidates.size === 0 && strict && f.required) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} runs ${label(f.path)}, which is not in the base commit`));
  }
  for (const e of refs.unknown) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)}: ${label(e)}, so what it runs cannot be known: put the code in a file with a literal path that the config runs, or guard its folder in .kiln/guardrail-paths`));
  if (refs.unknown.length > 0) {
    for (const t of argv) {
      for (const b of ["", ...bases]) {
        const p = t.startsWith("-") || t.includes("$") ? undefined : joinIn(b, t.replace(/\/+$/, ""));
        if (p !== undefined && isFolder(ctx, p)) unguarded(ctx, p, true, from.path, ", and a command that uses it is not understood");
      }
    }
  }
  if (refs.scripts.length === 0) return;
  const pmDir = refs.folder?.tool === "pm" ? refs.folder.dir : "";
  const scripts = await packageScripts(ctx, pmDir);
  const pkgLabel = pmDir === "" ? "package.json" : `${pmDir}/package.json`;
  for (const name of refs.scripts) {
    for (const s of [`pre${name}`, name, `post${name}`]) {
      const text = scripts.get(s);
      const key = `${pmDir}|${s}`;
      if (text === undefined || seen.has(key)) continue;
      if (depth >= MAX_SCRIPT_DEPTH) {
        push(ctx, issue("error", "guardrail_limit", `package.json scripts call each other more than ${MAX_SCRIPT_DEPTH} levels deep (${label(s)})`));
        continue;
      }
      const via = { path: `${pkgLabel} (script ${s})`, chain: from.chain };
      const inner = commandsOf(text);
      const innerBases = basesOf(ctx, inner, pmDir === "" ? [] : [pmDir]);
      for (const c of inner) await followCommand(ctx, c, via, true, depth + 1, new Set([...seen, key]), innerBases);
    }
  }
}

async function scanJs(ctx: Ctx, item: Item, text: string): Promise<void> {
  let r;
  try {
    r = analyzeSource(item.path, text);
  } catch {
    push(ctx, issue("error", "guardrail_unresolved", `${label(item.path)} could not be read as code, so its imports were not followed`));
    return;
  }
  if (r.unchecked.length > 0) {
    const more = r.unchecked.length > 1 ? ` (+${r.unchecked.length - 1} more)` : "";
    push(ctx, issue("error", "guardrail_unresolved", `${label(item.path)}: its imports cannot be read from the text (${label(r.unchecked[0] as string)}${more}): guard the files it loads by hand in .kiln/guardrail-paths`));
  }
  for (const spec of new Set(r.edges.map((e) => e.specifier))) resolveSpecifier(ctx, item, spec);
  const strings = new Set<string>();
  for (const t of tokenize(text, { recover: true }).tokens) if (t.t === "s" && t.v.length < 300) strings.add(decodeJsString(t.v));
  for (const s of strings) resolveString(ctx, item, s);
}

async function scanConfig(ctx: Ctx, item: Item, text: string): Promise<void> {
  let doc: unknown;
  try {
    doc = parseConfig(item.path, text, MAX_FILE_BYTES);
  } catch {
    push(ctx, issue("error", "guardrail_unresolved", `${label(item.path)} could not be parsed as JSON or YAML, so the plugins and presets it names were not followed`));
    return;
  }
  for (const name of configNames(doc)) resolveString(ctx, item, name);
  if (item.path === CHECKS_FILE) await scanChecks(ctx, item, doc);
}

async function scanChecks(ctx: Ctx, item: Item, doc: unknown): Promise<void> {
  const tiers = (doc as { tiers?: unknown } | null)?.tiers;
  for (const [tier, cfg] of Object.entries(typeof tiers === "object" && tiers !== null ? tiers : {})) {
    const commands = (cfg as { commands?: unknown } | null)?.commands;
    if (commands === undefined) continue;
    const ok = Array.isArray(commands) && commands.every((c) => Array.isArray(c) && c.every((a) => typeof a === "string"));
    if (!ok) {
      push(ctx, issue("error", "guardrail_unresolved", `${CHECKS_FILE}: the commands of ${label(tier)} are not a list of argument lists, so what they run was not followed`));
      continue;
    }
    for (const argv of commands as string[][]) await followCommand(ctx, argv, item, true);
  }
}

/** Reads one queued file by its kind. */
export async function scanItem(ctx: Ctx, item: Item): Promise<void> {
  const kind = item.path === "package.json" || item.path === CHECKS_FILE ? "config" : classify(item.path);
  if (kind === undefined) return;
  if (kind === "unread") {
    ctx.unread.add(item.path);
    return;
  }
  const text = await readText(ctx, item.path);
  if (text === undefined) return;
  if (ctx.kitFiles.get(item.path) === text) return; // a file of the kit, unchanged
  if (kind === "js") await scanJs(ctx, item, text);
  else if (kind === "config") await scanConfig(ctx, item, text);
  else await scanShell(ctx, item, text);
}

const MANIFEST_RE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(?:json|lock)|pyproject\.toml|poetry\.lock|Cargo\.(?:toml|lock)|go\.(?:mod|sum))$/;
const MAKE_FILE_RE = /(?:^|\/)(?:Makefile|GNUmakefile|makefile)$|\.mk$/;

const DOC_RE = /(?:^|\/)(?:README|LICENSE|LICENCE|CHANGELOG|NOTICE|AUTHORS|\.git[a-z]*)[^/]*$|\.(?:md|markdown|txt|map|css|html?|csv|tsv|svg|png|jpe?g|gif|ico|lock|log|snap)$/i;

/** A word that names an existing file: every type counts, so that no tool is outside the net. A file in a folder gets the folder rule (it may be program code); a file in the root is guarded by its own line. */
function reachWord(ctx: Ctx, path: string, from: Item): void {
  if (path.includes("/")) reachRun(ctx, path, from);
  else reachFile(ctx, path, from);
}

/** A shell script or a Makefile. The commands go through the same rules as every other source; the net is: every word that names an existing file of the repo, below the root or any folder the script goes to, is reached. */
async function scanShell(ctx: Ctx, item: Item, text: string): Promise<void> {
  const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
  const expanded = expandScriptDir(text, dir);
  const commands = MAKE_FILE_RE.test(item.path) ? makefileCommands(expanded).flatMap((c) => commandsOf(c)) : commandsOf(expanded);
  const bases = basesOf(ctx, commands, dir === "" ? [] : [dir]);
  for (const argv of commands) await followCommand(ctx, argv, item, false, 0, new Set(), bases);
  for (const w of wordsOf(expanded)) {
    for (const b of ["", ...bases]) {
      const c = joinIn(b, w);
      if (c === undefined || ctx.files.get(c) !== "file" || MANIFEST_RE.test(c) || DOC_RE.test(c) || c === item.path) continue;
      reachWord(ctx, c, item);
    }
  }
}
