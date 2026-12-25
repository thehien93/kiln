import { posix } from "node:path";
import { compile, expandBraces } from "../../contract/guardrail.ts";
import type { Compiled } from "../../contract/guardrail.ts";
import { parseUntrusted } from "../../contract/parse.ts";
import { parseConfig } from "./config-refs.ts";
import type { Ctx } from "./context.ts";
import { MAX_FILE_BYTES, issue, push, readText } from "./context.ts";
import { label } from "./line.ts";

const MAX_PACKAGES = 300;
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "resolutions", "overrides"] as const;
const LOCAL_SPEC = /^(file|link|portal):(.*)$/;

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** True when the whole path matches the pattern, segment by segment (`*` stays inside a segment, `**` spans any number). Unlike the guardrail overlap test, a parent folder does not match. */
function matchesExactly(segs: readonly string[], g: Compiled): boolean {
  let states = new Set<number>([0]);
  const close = (s: Set<number>): Set<number> => {
    for (const i of [...s].sort((a, b) => a - b)) for (let k = i; k < g.matchers.length && g.matchers[k] === null; k++) s.add(k + 1);
    return s;
  };
  states = close(states);
  for (const seg of segs) {
    const next = new Set<number>();
    for (const s of states) {
      const m = g.matchers[s];
      if (m === undefined) continue;
      if (m === null) next.add(s);
      else if (m.test(seg)) next.add(s + 1);
    }
    states = close(next);
  }
  return states.has(g.matchers.length);
}

function patternsOf(v: unknown): string[] {
  const list = Array.isArray(v) ? v : (rec(v)?.["packages"] as unknown);
  return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string" && p.length < 300) : [];
}

function compiled(patterns: readonly string[]): Compiled[] {
  const out: Compiled[] = [];
  for (const p of patterns) {
    try {
      out.push(...expandBraces(p.replace(/\/+$/, "")).map(compile));
    } catch {
      // A pattern that cannot be compiled matches no folder here; the member packages it would name are then not found, and the finding below says so.
    }
  }
  return out;
}

async function readJson(ctx: Ctx, path: string): Promise<Record<string, unknown> | undefined> {
  const text = await readText(ctx, path);
  if (text === undefined) return undefined;
  try {
    return rec(parseConfig(path, text, MAX_FILE_BYTES));
  } catch {
    push(ctx, issue("error", "guardrail_unresolved", `${label(path)} could not be parsed, so the packages it names were not resolved`));
    return undefined;
  }
}

function addLocalDeps(ctx: Ctx, doc: Record<string, unknown>, dir: string, from: string): void {
  const specs: [string, string][] = [];
  for (const f of DEP_FIELDS) for (const [k, v] of Object.entries(rec(doc[f]) ?? {})) if (typeof v === "string") specs.push([k, v]);
  for (const [k, v] of Object.entries(rec(rec(doc["pnpm"])?.["overrides"]) ?? {})) if (typeof v === "string") specs.push([k, v]);
  for (const [name, spec] of specs) {
    const m = LOCAL_SPEC.exec(spec);
    if (m === null) continue;
    const target = posix.normalize(posix.join(dir === "" ? "." : dir, (m[2] as string).replace(/^\/\//, "")));
    const rel = target === "." ? "" : target;
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
      push(ctx, issue("error", "guardrail_unresolved", `${label(from)}: ${label(name)} points to ${label(m[2] as string)}, outside the repository`));
    } else if (rel !== "" && !/\.(tgz|tar\.gz|zip)$/.test(rel) && !ctx.pkgs.has(name)) ctx.pkgs.set(name, rel);
  }
}

/** Names of packages that live in the repo: workspace members, and `file:`, `link:` and `portal:` dependencies. Fills `ctx.pkgs` and the root scripts. */
export async function loadPackages(ctx: Ctx): Promise<void> {
  const rootPkg = ctx.files.get("package.json") === "file" ? await readJson(ctx, "package.json") : undefined;
  if (rootPkg !== undefined) {
    for (const [k, v] of Object.entries(rec(rootPkg["scripts"]) ?? {})) if (typeof v === "string") ctx.scripts.set(k, v);
    addLocalDeps(ctx, rootPkg, "", "package.json");
  }
  const patterns = patternsOf(rootPkg?.["workspaces"]);
  if (ctx.files.get("pnpm-workspace.yaml") === "file") {
    const text = await readText(ctx, "pnpm-workspace.yaml");
    try {
      if (text !== undefined) patterns.push(...patternsOf(parseUntrusted(text, "yaml", MAX_FILE_BYTES)));
    } catch {
      push(ctx, issue("error", "guardrail_unresolved", "pnpm-workspace.yaml could not be parsed, so the workspace packages were not resolved"));
    }
  }
  const include = compiled(patterns.filter((p) => !p.startsWith("!")));
  const exclude = compiled(patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1)));
  if (include.length === 0) return;
  const members = ctx.sorted.filter((p) => p.endsWith("/package.json") && ctx.files.get(p) === "file").map((p) => p.slice(0, -"/package.json".length));
  let n = 0;
  for (const dir of members) {
    const segs = dir.split("/");
    if (!include.some((g) => matchesExactly(segs, g)) || exclude.some((g) => matchesExactly(segs, g))) continue;
    if (++n > MAX_PACKAGES) {
      push(ctx, issue("error", "guardrail_limit", `more than ${MAX_PACKAGES} workspace packages: the rest were not resolved`));
      return;
    }
    const doc = await readJson(ctx, `${dir}/package.json`);
    if (doc === undefined) continue;
    if (typeof doc["name"] === "string" && !ctx.pkgs.has(doc["name"])) ctx.pkgs.set(doc["name"], dir);
    addLocalDeps(ctx, doc, dir, `${dir}/package.json`);
  }
}
