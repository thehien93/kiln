import { readdir, readFile } from "node:fs/promises";
import { ContractError } from "../../contract/errors.ts";
import { KIT_DIR, dataLines } from "../../guardrails/kit.ts";
import { compileUnicodeSet } from "../../guardrails/match.ts";
import type { TreeEntry, TreeSource } from "../../guardrails/tree-source.ts";
import type { Finding } from "../types.ts";
import { commandsOf } from "./commands.ts";
import type { Ctx } from "./context.ts";
import { MAX_FINDINGS, MAX_TREE_ENTRIES, isGuarded, issue, push, readText } from "./context.ts";
import { label } from "./line.ts";
import { loadPackages } from "./packages.ts";
import { classify, enqueue } from "./reach.ts";
import { CHECKS_FILE, followCommand, scanItem } from "./scan.ts";

const PROJECT_LIST = ".kiln/guardrail-paths";
const NOT_ROOT = /^\.github\/|(?:^|\/)\.(?:claude|codex|agents)\//;

export type Resolution = {
  findings: Finding[];
  /** Findings that a line in `.kiln/guardrail-paths` fixes. */
  fixable: ReadonlySet<Finding>;
  /** The lines to add, de-duplicated, a folder line replacing the lines inside it. */
  lines: string[];
  /** False when the tree could not be listed at all. */
  listed: boolean;
};

/** The files that the kit ships and that a project may run unchanged: they are known to read only their own siblings, so an identical copy is not read again. */
async function kitFiles(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = `${KIT_DIR}templates`;
  try {
    for (const name of (await readdir(`${root}/.kiln/lib`)).slice(0, 100)) out.set(`.kiln/lib/${name}`, await readFile(`${root}/.kiln/lib/${name}`, "utf8"));
    for (const name of ["Makefile", "scripts/verify"]) out.set(name, await readFile(`${root}/${name}`, "utf8"));
  } catch {
    // Without the kit's copies every file is read in full: stricter, never looser.
  }
  return out;
}

function fewer(lines: ReadonlySet<string>): string[] {
  const dirs = [...lines].filter((l) => l.endsWith("/**")).map((l) => l.slice(0, -2));
  return [...lines].filter((l) => l.endsWith("/**") || !dirs.some((d) => l.startsWith(d))).sort();
}

async function setup(ctx: Ctx, kitGlobs: readonly string[]): Promise<boolean> {
  let globs = [...kitGlobs];
  if (ctx.files.has(PROJECT_LIST)) {
    const text = ctx.files.get(PROJECT_LIST) === "file" ? await readText(ctx, PROJECT_LIST) : undefined;
    if (text === undefined) {
      if (ctx.files.get(PROJECT_LIST) !== "file") push(ctx, issue("error", "guardrail_unreadable", `${PROJECT_LIST} is not a regular file`));
      return false;
    }
    globs = [...globs, ...dataLines(text)];
  }
  try {
    ctx.set = compileUnicodeSet(globs);
  } catch (e) {
    if (!(e instanceof ContractError)) throw e;
    push(ctx, issue("error", "guardrail_unreadable", `${PROJECT_LIST} has a glob that is not supported: ${label(e.issues[0]?.path ?? "")}`));
    return false;
  }
  return true;
}

function roots(ctx: Ctx): string[] {
  const found = ctx.sorted.filter((p) => ctx.files.get(p) === "file" && !NOT_ROOT.test(p) && classify(p) !== undefined && isGuarded(ctx, p));
  return [...new Set([...found, ...["package.json", CHECKS_FILE].filter((p) => ctx.files.get(p) === "file")])];
}

function summarize(ctx: Ctx): void {
  for (const p of ctx.foreignGuarded) ctx.unread.delete(p);
  if (ctx.unread.size > 0) {
    const names = [...ctx.unread].sort().slice(0, 5).map(label).join(", ");
    push(ctx, issue("warn", "guardrail_format_unread", `${ctx.unread.size} file(s) that the grader config may read are in a format or a shell form that is not followed (${names}${ctx.unread.size > 5 ? ", ..." : ""}): paths they name are not checked; JSON, YAML, JS/TS, argument lists and plain shell lines are`));
  }
  if (ctx.foreignGuarded.size > 0) {
    const names = [...ctx.foreignGuarded].sort().slice(0, 5).map(label).join(", ");
    push(ctx, issue("warn", "guardrail_format_unread", `${ctx.foreignGuarded.size} program file(s) that the grader config runs are in a language that is not followed, in a folder that is guarded as a whole (${names}${ctx.foreignGuarded.size > 5 ? ", ..." : ""}): what they import from outside that folder is not seen`));
  }
  if (ctx.hidden > 0) ctx.findings.push(issue("warn", "guardrail_limit", `${ctx.hidden} more finding(s) were not shown (limit ${MAX_FINDINGS})`));
}

/**
 * The files and folders that the grader config reads (spec 7.3) and that no guardrail glob covers. Reads text only; no
 * repo code runs. Starts from the guarded config files, the root package.json and `.kiln/checks.json`, follows imports,
 * requires, plugin and preset names, and the files that commands run, up to MAX_FILES_READ files.
 */
export async function resolveGuardrailImports(source: TreeSource, kitGlobs: readonly string[], opts: { commands?: readonly string[] } = {}): Promise<Resolution> {
  const ctx = { source, files: new Map(), sorted: [], pkgs: new Map(), scripts: new Map(), pkgScripts: new Map(), findings: [], fixable: new Set(), lines: new Set(), keys: new Set(), reported: new Set(), foreignGuarded: new Set(), covered: new Set(), visited: new Set(), queue: [], unread: new Set(), kitFiles: await kitFiles(), reads: 0, bytes: 0, hidden: 0, limitHit: false } as unknown as Ctx;
  const done = (listed: boolean): Resolution => ({ findings: ctx.findings, fixable: ctx.fixable, lines: fewer(ctx.lines), listed });
  let entries: TreeEntry[];
  try {
    entries = await source.list();
  } catch {
    push(ctx, issue("error", "guardrail_unreadable", "the tree of the base commit could not be listed"));
    return done(false);
  }
  if (entries.length > MAX_TREE_ENTRIES) {
    push(ctx, issue("error", "guardrail_limit", `the base commit has more than ${MAX_TREE_ENTRIES} entries`));
    return done(true);
  }
  for (const e of entries) if (e.invalidName !== true) ctx.files.set(e.path, e.kind);
  ctx.sorted = [...ctx.files.keys()].sort();
  if (!(await setup(ctx, kitGlobs))) return done(true);
  await loadPackages(ctx);
  const start = { path: ".kiln/project.yaml", chain: [] as string[] };
  for (const p of roots(ctx)) enqueue(ctx, p, { path: p, chain: [] });
  for (const c of opts.commands ?? []) for (const argv of commandsOf(c)) await followCommand(ctx, argv, { ...start, path: "commands.verify of .kiln/project.yaml" }, true);
  for (let item = ctx.queue.shift(); item !== undefined; item = ctx.queue.shift()) await scanItem(ctx, item);
  summarize(ctx);
  return done(true);
}
