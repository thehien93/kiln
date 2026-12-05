import { ContractError } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";

/**
 * "Does a writable path overlap a guardrail glob?" (registration check, spec 7.4 step 5)
 *
 * A writable path P may be a directory, so it is treated as one. P conflicts with glob G when:
 *  1. G matches P itself or an ancestor of P (P is a guarded path or lives inside a guarded
 *     directory). `X/**` counts as matching X, so `.claude/**` guards a directory named `.claude`.
 *  2. G's literal prefix (the leading segments before the first wildcard segment) lies inside P or
 *     equals P: `packages/` vs `packages/eslint-config/**`, `scripts/` vs `scripts/verify`.
 *     A glob that starts with a wildcard segment (`**` + `/AGENTS*.md`) has an empty prefix and
 *     can only conflict through rule 1.
 *  3. P is the repo root: always.
 * A guardrail file that merely appears inside a writable directory (`test-results/AGENTS.md` for
 * `**` + `/AGENTS*.md`) is deliberately not a conflict: spec 7.4 steps (3), (4) and (6) compare every
 * matching file, also inside writable_paths, and empty those directories before verify.
 * Comparison is case-insensitive (macOS and Windows checkouts). Globs are repo-root-relative, `/`-separated and anchored (no implicit `**` prefix):
 * `**` matches any number of segments, `*` and `?` stay inside one segment, `[a-z]` is a class
 * and `{a,b}` an alternation.
 */

const MAX_BRACE_EXPANSIONS = 64;

export function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open === -1) return [glob];
  let depth = 0;
  let close = -1;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}" && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close === -1) return [glob];
  const parts: string[] = [];
  let start = open + 1;
  depth = 0;
  for (let i = open + 1; i < close; i++) {
    const c = glob[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === "," && depth === 0) {
      parts.push(glob.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(glob.slice(start, close));
  const out = parts.flatMap((p) => expandBraces(glob.slice(0, open) + p + glob.slice(close + 1)));
  if (out.length > MAX_BRACE_EXPANSIONS) throw new RangeError("too many brace alternatives");
  return out;
}

function segmentRegex(seg: string): RegExp {
  let re = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i] as string;
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = seg.indexOf("]", i + 2);
      if (end === -1) {
        re += "\\[";
      } else {
        let body = seg.slice(i + 1, end);
        let neg = "";
        if (body.startsWith("!") || body.startsWith("^")) {
          neg = "^";
          body = body.slice(1);
        }
        re += `[${neg}${body.replace(/[\\\]^]/g, "\\$&")}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

export type Compiled = { segments: string[]; matchers: (RegExp | null)[] }; // null = `**`

export function compile(glob: string): Compiled {
  const segments = glob.split("/").filter((s) => s !== "" && s !== ".");
  return { segments, matchers: segments.map((s) => (s === "**" ? null : segmentRegex(s))) };
}

function closure(states: Set<number>, g: Compiled): Set<number> {
  for (const s of [...states].sort((a, b) => a - b)) {
    let i = s;
    while (i < g.matchers.length && g.matchers[i] === null) {
      i++;
      states.add(i);
    }
  }
  return states;
}

function literalPrefix(g: Compiled): string[] {
  const out: string[] = [];
  for (const seg of g.segments) {
    if (seg === "**" || /[*?[]/.test(seg)) break;
    out.push(seg);
  }
  return out;
}

export function overlaps(path: readonly string[], g: Compiled): boolean {
  const prefix = literalPrefix(g);
  if (path.length <= prefix.length && path.every((seg, i) => seg.toLowerCase() === prefix[i]?.toLowerCase())) return true;
  let states = closure(new Set([0]), g);
  for (const seg of path) {
    const next = new Set<number>();
    for (const s of states) {
      const m = g.matchers[s];
      if (m === undefined) continue;
      if (m === null) next.add(s);
      else if (m.test(seg)) next.add(s + 1);
    }
    states = closure(next, g);
    if (states.has(g.matchers.length)) return true; // G matches P or an ancestor of P
  }
  return false;
}

export function normalizeWritablePath(p: string): string[] {
  if (p.includes("\\") || p.includes("\0")) throw new ContractError("invalid_path", [{ path: p, message: "backslashes and NUL are not allowed" }]);
  if (p.startsWith("/") || p.startsWith("~")) throw new ContractError("invalid_path", [{ path: p, message: "path must be relative to the repo root" }]);
  const segs = p.split("/").filter((s) => s !== "" && s !== ".");
  if (segs.includes("..")) throw new ContractError("invalid_path", [{ path: p, message: "'..' is not allowed" }]);
  return segs;
}

/** Returns one issue per (writable path, glob) pair that overlaps. Empty array means no conflict. */
export function findWritableGuardrailConflicts(
  writablePaths: readonly string[],
  guardrailGlobs: readonly string[],
): ContractIssue[] {
  const compiled: { glob: string; list: Compiled[] }[] = guardrailGlobs.map((glob) => {
    if (glob.trim() === "" || glob.startsWith("!") || glob.includes("\\")) {
      throw new ContractError("invalid_glob", [{ path: glob, message: "unsupported guardrail glob" }]);
    }
    try {
      return { glob, list: expandBraces(glob).map(compile) };
    } catch {
      throw new ContractError("invalid_glob", [{ path: glob, message: "glob has too many alternatives" }]);
    }
  });
  const issues: ContractIssue[] = [];
  writablePaths.forEach((p, index) => {
    const segs = normalizeWritablePath(p);
    for (const { glob, list } of compiled) {
      if (list.some((g) => overlaps(segs, g))) {
        issues.push({ path: `/workspace/writable_paths/${index}`, message: `"${p}" overlaps guardrail glob "${glob}"` });
      }
    }
  });
  return issues;
}
