import { lstat, readdir, readFile } from "node:fs/promises";
import { posix } from "node:path";
import { matchGuardrail } from "./match.ts";
import type { GlobSet } from "./match.ts";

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
export type ImportViolation = { file: string; target: string; reason: "outside_repo" | "not_guarded" };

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

/** Violations among the imports of one file. `file` is repo-relative; targets resolve against its directory. */
export function checkImports(file: string, text: string, guard: GlobSet, exists: (path: string) => boolean): ImportViolation[] {
  const dir = posix.dirname(file);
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
      const resolved = posix.normalize(posix.join(dir, target));
      if (resolved === ".." || resolved.startsWith("../")) add(target, "outside_repo");
      else if (exists(resolved) && matchGuardrail(guard, resolved) === undefined) add(target, "not_guarded");
    }
  }
  return out;
}

const MARKDOWN = /\.(md|mdc|markdown)$/i;
const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_MD_BYTES = 1024 * 1024;

/**
 * Walks a checked-out tree (symlinks are never followed) and checks the imports of every guarded Markdown file.
 * `exists` is answered from the walk itself (case-insensitively, so a macOS checkout is not trusted to be
 * case-sensitive). `.git` and `node_modules` are skipped. A guarded Markdown file over 1 MiB is a violation of
 * its own: it cannot be checked.
 */
export async function scanTreeImports(root: string, guard: GlobSet): Promise<ImportViolation[]> {
  const files: { path: string; regular: boolean; size: number }[] = [];
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(rel === "" ? root : `${root}/${rel}`, { withFileTypes: true })) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(path);
      } else {
        const st = await lstat(`${root}/${path}`);
        files.push({ path, regular: st.isFile(), size: st.size });
      }
    }
  };
  await walk("");
  const present = new Set(files.map((f) => f.path.toLowerCase()));
  const exists = (p: string): boolean => present.has(p.toLowerCase());
  const out: ImportViolation[] = [];
  for (const f of files.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (!f.regular || !MARKDOWN.test(f.path) || matchGuardrail(guard, f.path) === undefined) continue;
    if (f.size > MAX_MD_BYTES) {
      out.push({ file: f.path, target: "(file too large to check)", reason: "not_guarded" });
      continue;
    }
    out.push(...checkImports(f.path, await readFile(`${root}/${f.path}`, "utf8"), guard, exists));
  }
  return out;
}
