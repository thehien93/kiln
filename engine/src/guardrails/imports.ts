import { posix } from "node:path";
import { GitError } from "../git/errors.ts";
import type { Listing } from "../grader/tree.ts";
import { scanBoundLink } from "./link-content.ts";
import { linkClassifier } from "./link-rule.ts";
import { matchGuardrail } from "./match.ts";
import type { GlobSet } from "./match.ts";
import { ScanLimitError } from "./tree-source.ts";
import type { TreeSource } from "./tree-source.ts";

/**
 * Policy for `@path` imports (spike gap 1). Claude loads any file a CLAUDE.md imports, so an import target
 * outside the guarded set is an instruction channel: an agent edits it in run N and run N+1 loads it.
 *
 * Rule: in a guarded Markdown file, every `@path` token must either name nothing that exists in the tree being
 * checked, or name a file that is itself guarded (`CLAUDE.md` -> `@AGENTS.md` is fine). Tokens that leave the
 * repo (`~`, absolute, `..` past the root) are always violations.
 *
 * This does NOT imitate Claude's Markdown parser. Code fences (any length, any marker) and inline code are
 * ignored completely: every token counts, so an import cannot hide behind a fence that our reading and Claude's
 * disagree on. The cost is noise (`@playwright/test` in prose), removed by the exists test: a token is a
 * violation only if the file is there. The scan runs before every spawn, so `docs/evil.md` counts the moment
 * it exists. Guarded targets are checked too (scanTreeImports reads every guarded Markdown file), so chains stay closed.
 */
export type ImportViolation = { file: string; target: string; reason: "outside_repo" | "not_guarded" | "symlink" | "submodule" | "too_large" | "unreadable" | "bad_name" };

const DELIMS = /[`)\]>"'*,;<|{}]/;
const TRAILING = /[.,;:!?'")\]>*`]+$/;

/** Raw tokens: a `@` at the start of a line or after any character that cannot be part of a word, path or e-mail. */
export function importTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![\w.\-/@+%])@(\S+)/gu)) out.push(m[1] as string);
  return out;
}

/** The literal token, the token cut at the first delimiter, and each without trailing punctuation. Never empty. */
function candidates(token: string): string[] {
  const cut = token.split(DELIMS, 1)[0] as string;
  return [...new Set([token, token.replace(TRAILING, ""), cut, cut.replace(TRAILING, "")])].filter((c) => c !== "");
}

/** Every in-repo path that the imports of `text` name, resolved against each of `dirs`. Tokens that leave the repository are not here (see checkImportsIn). */
export function importPaths(text: string, dirs: readonly string[]): string[] {
  const out = new Set<string>();
  for (const token of importTokens(text)) {
    for (const target of candidates(token)) {
      if (target.startsWith("~") || target.startsWith("/") || target.includes("\\") || target.includes("\0")) continue;
      for (const dir of dirs) {
        const resolved = posix.normalize(posix.join(dir, target));
        if (resolved !== ".." && !resolved.startsWith("../")) out.add(resolved);
      }
    }
  }
  return [...out];
}

/**
 * Violations among the imports of one text that is read as `file`. Each target resolves against EACH of `dirs`
 * (a reader may resolve from the directory of a link or from the one of its target): a violation in any is a violation.
 */
export function checkImportsIn(file: string, text: string, guard: GlobSet, exists: (path: string) => boolean, dirs: readonly string[]): ImportViolation[] {
  const seen = new Set<string>();
  const out: ImportViolation[] = [];
  const add = (target: string, reason: ImportViolation["reason"]): void => {
    if (seen.has(`${target}\0${reason}`)) return;
    seen.add(`${target}\0${reason}`);
    out.push({ file, target, reason });
  };
  for (const token of importTokens(text)) {
    for (const target of candidates(token)) {
      if (target.startsWith("~") || target.startsWith("/") || target.includes("\\") || target.includes("\0")) {
        add(target, "outside_repo");
        continue;
      }
      for (const dir of dirs) {
        const resolved = posix.normalize(posix.join(dir, target));
        if (resolved === ".." || resolved.startsWith("../")) add(target, "outside_repo");
        else if (exists(resolved) && matchGuardrail(guard, resolved) === undefined) add(target, "not_guarded");
      }
    }
  }
  return out;
}

/** Violations among the imports of one file. `file` is repo-relative; targets resolve against its directory. */
export function checkImports(file: string, text: string, guard: GlobSet, exists: (path: string) => boolean): ImportViolation[] {
  return checkImportsIn(file, text, guard, exists, [posix.dirname(file)]);
}

class UnreadableLink extends Error {}

/** The verdict of the shared rule for one link, with a target that cannot be read or is too long told apart. */
type Verdict = { kind: "bound"; via: string[]; end: string; dir?: string } | { kind: "refused" | "unreadable" | "too_large" };
async function classifyLink(classify: ReturnType<typeof linkClassifier>, source: TreeSource, path: string): Promise<Verdict> {
  try {
    if (source.readLink === undefined) return { kind: "refused" };
    const target = await source.readLink(path);
    if (target === undefined) return { kind: "unreadable" };
    const v = await classify(path, target, false);
    return v.kind === "bound" ? v : { kind: "refused" };
  } catch (err) {
    if (err instanceof UnreadableLink) return { kind: "unreadable" };
    if ((err instanceof GitError && err.code === "OUTPUT_LIMIT") || err instanceof ScanLimitError) return { kind: "too_large" };
    throw err;
  }
}

const MARKDOWN = /\.(md|mdc|markdown)$/i;

/**
 * Scans a tree (a SHA in `engine.git` for the engine, a directory for `kiln doctor` and tests):
 * - a guarded path whose name is not valid UTF-8 is a violation (matched on its lossy name; it cannot be read);
 * - a guarded path that is a submodule is a violation: it brings in files this scan never sees;
 * - a guarded symlink is judged by the same rule as the export (`linkClassifier`): it is accepted only when that rule says
 *   `bound` (it ends at guarded regular files of this tree, so its content is scanned as those files). A link that leaves the
 *   repository (`absent` for the export), loops, ends at an unguarded file or is unreadable is a violation. The export's further
 *   refusal, a chain through a path that the engine empties, needs the project's paths and is not known here;
 * - every guarded regular Markdown file has its imports checked, with `exists` answered from the listing
 *   (case-insensitive, so a macOS checkout is not trusted to be case-sensitive);
 * - a guarded Markdown file that cannot be read, or is over the source's size limit, is a violation of its own.
 * Results are sorted by path. Other errors from the source propagate: a scan that failed is not a clean scan.
 */
export async function scanTreeImports(source: TreeSource, guard: GlobSet): Promise<ImportViolation[]> {
  const entries = [...(await source.list())].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const present = new Set(entries.map((e) => e.path.toLowerCase()));
  const exists = (p: string): boolean => present.has(p.toLowerCase());
  const out: ImportViolation[] = [];
  const listing: Listing = new Map(entries.filter((e) => e.invalidName !== true).map((e) => [e.path, { mode: e.kind === "symlink" ? "120000" : e.kind === "submodule" ? "160000" : (e.mode ?? "100644"), oid: e.path }]));
  const classify = linkClassifier(listing, (p) => matchGuardrail(guard, p) !== undefined, async (path) => {
    const t = await source.readLink?.(path);
    if (t === undefined) throw new UnreadableLink();
    return t;
  });
  const byLower = new Map<string, string[]>();
  for (const p of listing.keys()) byLower.set(p.toLowerCase(), [...(byLower.get(p.toLowerCase()) ?? []), p]);
  const ctx = { source, guard, listing, sorted: [...listing.keys()].sort(), exists, byLower };
  for (const e of entries) {
    if (matchGuardrail(guard, e.path) === undefined) continue;
    if (e.invalidName === true) {
      out.push({ file: e.path, target: "(name is not valid UTF-8)", reason: "bad_name" });
      continue;
    }
    if (e.kind === "symlink") {
      const v = await classifyLink(classify, source, e.path);
      if (v.kind === "bound") out.push(...(await scanBoundLink(ctx, e.path, v)));
      else out.push({ file: e.path, target: v.kind === "unreadable" ? "(unreadable)" : v.kind === "too_large" ? "(link target too large)" : "(symlink)", reason: v.kind === "refused" ? "symlink" : v.kind });
      continue;
    }
    if (e.kind !== "file") {
      out.push({ file: e.path, target: `(${e.kind})`, reason: e.kind });
      continue;
    }
    if (!MARKDOWN.test(e.path)) continue;
    let buf: Buffer | undefined;
    try {
      buf = await source.read(e.path);
    } catch (err) {
      if ((err instanceof GitError && err.code === "OUTPUT_LIMIT") || err instanceof ScanLimitError) {
        out.push({ file: e.path, target: "(file too large to check)", reason: "too_large" });
        continue;
      }
      throw err;
    }
    if (buf === undefined) out.push({ file: e.path, target: "(unreadable)", reason: "unreadable" });
    else out.push(...checkImports(e.path, buf.toString("utf8"), guard, exists));
  }
  return out;
}
