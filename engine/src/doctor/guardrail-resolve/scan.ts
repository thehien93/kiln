import { analyzeSource, decodeJsString } from "../../../../kit/templates/.kiln/lib/arch-imports.mjs";
import { tokenize } from "../../../../kit/templates/.kiln/lib/arch-tokens.mjs";
import { commandsOf, refsOfArgv } from "./commands.ts";
import { configNames, parseConfig } from "./config-refs.ts";
import type { Ctx, Item } from "./context.ts";
import { MAX_FILE_BYTES, issue, push, readText } from "./context.ts";
import { label } from "./line.ts";
import { classify, reachFile, resolveSpecifier, resolveString } from "./reach.ts";

export const CHECKS_FILE = ".kiln/checks.json";
const MAX_SCRIPT_DEPTH = 4;

/** What runs from one command: repo files are reached, root scripts are followed, what the text cannot decide is a finding (strict) or one aggregated note. */
export function followCommand(ctx: Ctx, argv: readonly string[], from: Item, strict: boolean, depth = 0, seen: ReadonlySet<string> = new Set()): void {
  const refs = refsOfArgv(argv);
  for (const f of refs.files) {
    if (f.path.startsWith("../") || f.path.startsWith("/")) continue;
    if (ctx.files.has(f.path)) reachFile(ctx, f.path, from);
    else if (strict && f.required) push(ctx, issue("error", "guardrail_unresolved", `${label(from.path)} runs ${label(f.path)}, which is not in the base commit`));
  }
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
  const kit = item.path.startsWith(".kiln/lib/") ? ctx.kitLib.get(item.path.slice(".kiln/lib/".length)) : undefined;
  if (kit === text) return; // the kit's own runner file, unchanged: it imports only its siblings
  if (kind === "js") await scanJs(ctx, item, text);
  else if (kind === "config") await scanConfig(ctx, item, text);
  else for (const argv of commandsOf(text)) followCommand(ctx, argv, item, false);
}
