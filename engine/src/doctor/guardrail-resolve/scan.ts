import { analyzeSource, decodeJsString } from "../../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { tokenize } from "../../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { commandsOf, expandScriptDir, makefileCommands, refsOfArgv, wordsOf } from "./commands.ts";
import { configNames, parseConfig } from "./config-refs.ts";
import type { Ctx, Item } from "./context.ts";
import { MAX_FILE_BYTES, dirGuarded, issue, push, readText, unguarded } from "./context.ts";
import { label } from "./line.ts";
import { posix } from "node:path";
import { classify, reachFile, resolveSpecifier, resolveString } from "./reach.ts";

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

/** What runs from one command: repo files are reached, root scripts are followed, what the text cannot decide is a finding (strict) or one aggregated note. `scriptDir`: the folder of the shell script that holds the command, tried after the repo root. */
export function followCommand(ctx: Ctx, argv: readonly string[], from: Item, strict: boolean, depth = 0, seen: ReadonlySet<string> = new Set(), scriptDir?: string): void {
  const refs = refsOfArgv(argv);
  for (const f of refs.files) {
    if (f.path.startsWith("../") || f.path.startsWith("/") || f.path.startsWith("node_modules/")) continue;
    const found = [f.path, ...(scriptDir !== undefined && scriptDir !== "" ? [`${scriptDir}/${f.path}`] : [])].filter((c) => ctx.files.has(c));
    for (const c of found) if (c !== from.path) reachRun(ctx, c, from);
    if (found.length === 0 && strict && f.required) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} runs ${label(f.path)}, which is not in the base commit`));
  }
  for (const e of refs.unknown) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)}: ${label(e)}, so what it runs cannot be known: put the code in a file with a literal path that the config runs, or guard its folder in .kiln/guardrail-paths`));
  for (const name of refs.scripts) {
    for (const s of [`pre${name}`, name, `post${name}`]) {
      const text = ctx.scripts.get(s);
      if (text === undefined || seen.has(s)) continue;
      if (depth >= MAX_SCRIPT_DEPTH) {
        push(ctx, issue("error", "guardrail_limit", `package.json scripts call each other more than ${MAX_SCRIPT_DEPTH} levels deep (${label(s)})`));
        continue;
      }
      const via = { path: `package.json (script ${s})`, chain: from.chain };
      for (const inner of commandsOf(text)) followCommand(ctx, inner, via, true, depth + 1, new Set([...seen, s]));
    }
  }
  for (const o of refs.opaque) {
    if (strict) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)}: ${label(o)}`));
    else ctx.unread.add(from.path);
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
  if (item.path === CHECKS_FILE) scanChecks(ctx, item, doc);
}

function scanChecks(ctx: Ctx, item: Item, doc: unknown): void {
  const tiers = (doc as { tiers?: unknown } | null)?.tiers;
  for (const [tier, cfg] of Object.entries(typeof tiers === "object" && tiers !== null ? tiers : {})) {
    const commands = (cfg as { commands?: unknown } | null)?.commands;
    if (commands === undefined) continue;
    const ok = Array.isArray(commands) && commands.every((c) => Array.isArray(c) && c.every((a) => typeof a === "string"));
    if (!ok) {
      push(ctx, issue("error", "guardrail_unresolved", `${CHECKS_FILE}: the commands of ${label(tier)} are not a list of argument lists, so what they run was not followed`));
      continue;
    }
    for (const argv of commands as string[][]) followCommand(ctx, argv, item, true);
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
  else scanShell(ctx, item, text);
}

const MANIFEST_RE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(?:json|lock)|pyproject\.toml|poetry\.lock|Cargo\.(?:toml|lock)|go\.(?:mod|sum))$/;
const MAKE_FILE_RE = /(?:^|\/)(?:Makefile|GNUmakefile|makefile)$|\.mk$/;

/** A shell script or a Makefile. Rules 1 and 2 (an interpreter needs a literal file, no eval or variable command) run on its commands; rule 3 is the net: every word that names an existing file of the repo is reached. */
function scanShell(ctx: Ctx, item: Item, text: string): void {
  const dir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
  const expanded = expandScriptDir(text, dir);
  const commands = MAKE_FILE_RE.test(item.path) ? makefileCommands(expanded).flatMap((c) => commandsOf(c)) : commandsOf(expanded);
  for (const argv of commands) followCommand(ctx, argv, item, false, 0, new Set(), dir);
  for (const w of wordsOf(expanded)) {
    for (const c of [posix.normalize(w), ...(dir === "" ? [] : [posix.normalize(`${dir}/${w}`)])]) {
      if (c.startsWith("../") || c.startsWith("/") || ctx.files.get(c) !== "file" || MANIFEST_RE.test(c)) continue;
      if (c === item.path) continue;
      if (runsUnreadable(c) && PROGRAM_RE.test(c)) reachRun(ctx, c, item);
      else if (classify(c) !== undefined) reachFile(ctx, c, item);
    }
  }
}
