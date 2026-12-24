import { posix } from "node:path";
import { GitError } from "../git/errors.ts";
import type { Listing } from "../grader/tree.ts";
import { checkImportsIn, importPaths } from "./imports.ts";
import type { ImportViolation } from "./imports.ts";
import { matchGuardrail } from "./match.ts";
import type { GlobSet } from "./match.ts";
import { ScanLimitError } from "./tree-source.ts";
import type { TreeSource } from "./tree-source.ts";

/** Files that one bound link may lead to (a chain of imports through files that no Markdown scan reaches): over this the link is reported. */
export const MAX_LINKED_FILES = 256;
const STRICT = new TextDecoder("utf-8", { fatal: true });
const REGULAR = new Set(["100644", "100755"]);
const MARKDOWN = /\.(md|mdc|markdown)$/i;

export interface LinkScanContext {
  source: TreeSource;
  guard: GlobSet;
  listing: Listing;
  /** Paths of the listing in code-unit order. */
  sorted: readonly string[];
  exists: (path: string) => boolean;
  /** Listing paths by lower-cased path: an import is looked up the way a case-insensitive checkout would read it. */
  byLower: ReadonlyMap<string, readonly string[]>;
}

type Text = { text: string } | { problem: ImportViolation["reason"]; target: string };

async function readText(source: TreeSource, path: string): Promise<Text> {
  let buf: Buffer | undefined;
  try {
    buf = await source.read(path);
  } catch (err) {
    if ((err instanceof GitError && err.code === "OUTPUT_LIMIT") || err instanceof ScanLimitError) return { problem: "too_large", target: "(file too large to check)" };
    throw err;
  }
  if (buf === undefined) return { problem: "unreadable", target: "(unreadable)" };
  try {
    const text = STRICT.decode(buf);
    return text.includes("\0") ? { problem: "unreadable", target: "(not text)" } : { text };
  } catch {
    return { problem: "unreadable", target: "(not text)" };
  }
}

/**
 * A bound guardrail link is read by the agent as the file at the link's path, so its content is scanned as that file, whatever
 * the name of the file it leads to (a `.txt` is read as CLAUDE.md when CLAUDE.md links to it). Every import of that content is checked against
 * EVERY directory it may be read from: the link's, the directory of each link on the way, and the target's. The files that
 * the imports lead to (guarded, regular, not Markdown: the main loop never reads those) are scanned the same way, with the directory of
 * their own path, up to MAX_LINKED_FILES. Content that cannot be scanned (too large, binary, not UTF-8) is reported on the link.
 */
export async function scanBoundLink(c: LinkScanContext, link: string, v: { via: readonly string[]; end: string; dir?: string }): Promise<ImportViolation[]> {
  const out: ImportViolation[] = [];
  const onWay = v.via.filter((p) => c.listing.get(p)?.mode === "120000").map((p) => posix.dirname(p));
  const targets = v.dir === undefined ? [{ at: link, from: v.end }] : below(c.sorted, v.dir).map((f) => ({ at: `${link}${f.slice(v.dir!.length)}`, from: f }));
  const visited = new Set<string>();
  for (const t of targets) {
    const queue: Array<{ from: string; dirs: string[] }> = [{ from: t.from, dirs: [...new Set([posix.dirname(t.at), ...onWay, posix.dirname(t.from)])] }];
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (visited.has(`${t.at}\0${item.from}`)) continue;
      visited.add(`${t.at}\0${item.from}`);
      if (visited.size > MAX_LINKED_FILES) {
        out.push({ file: link, target: "(too many files behind the link)", reason: "too_large" });
        return out;
      }
      const r = await readText(c.source, item.from);
      if ("problem" in r) {
        out.push({ file: link, target: r.target, reason: r.problem });
        continue;
      }
      out.push(...checkImportsIn(link, r.text, c.guard, c.exists, item.dirs));
      for (const p of importPaths(r.text, item.dirs)) {
        for (const actual of c.byLower.get(p.toLowerCase()) ?? []) {
          const e = c.listing.get(actual);
          if (e !== undefined && REGULAR.has(e.mode) && !MARKDOWN.test(actual) && matchGuardrail(c.guard, actual) !== undefined) queue.push({ from: actual, dirs: [posix.dirname(actual)] });
        }
      }
    }
  }
  return dedupe(out);
}

function dedupe(vs: ImportViolation[]): ImportViolation[] {
  const seen = new Set<string>();
  return vs.filter((v) => {
    const k = `${v.file}\0${v.target}\0${v.reason}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

/** Files below directory `d`, from a sorted listing: found by bisection, so many links cost little (L86). */
function below(sorted: readonly string[], d: string): string[] {
  const prefix = `${d}/`;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  const out: string[] = [];
  for (let i = lo; i < sorted.length && sorted[i]!.startsWith(prefix); i++) out.push(sorted[i]!);
  return out;
}
