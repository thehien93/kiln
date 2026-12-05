import { ContractError } from "../contract/errors.ts";
import { compile, expandBraces, normalizeWritablePath, overlaps } from "../contract/guardrail.ts";
import type { Compiled } from "../contract/guardrail.ts";

export type GlobSet = { entries: readonly { glob: string; compiled: readonly Compiled[] }[] };

/** Compiles globs with the same syntax and the same validation as the registration check (contract/guardrail.ts). */
export function compileGlobSet(globs: readonly string[]): GlobSet {
  return {
    entries: globs.map((glob) => {
      if (glob.trim() === "" || glob.startsWith("!") || glob.includes("\\")) {
        throw new ContractError("invalid_glob", [{ path: glob, message: "unsupported guardrail glob" }]);
      }
      try {
        return { glob, compiled: expandBraces(glob).map(compile) };
      } catch {
        throw new ContractError("invalid_glob", [{ path: glob, message: "glob has too many alternatives" }]);
      }
    }),
  };
}

/**
 * The first glob that guards a repo-relative path, or undefined. A path is guarded when a glob matches it or
 * one of its parent directories (`.github/**` guards `.github/workflows/ci.yml`). The check is deliberately
 * the registration check's: it also guards a file that stands where a guarded directory's literal prefix is
 * (a file `scripts` against `scripts/verify`), which is a guardrail change too. Case-insensitive.
 * Throws ContractError `invalid_path` for `..`, absolute, `~`, backslash or NUL paths: never treat them as unguarded.
 */
export function matchGuardrail(set: GlobSet, path: string): string | undefined {
  const segs = normalizeWritablePath(path);
  for (const { glob, compiled } of set.entries) {
    if (compiled.some((g) => overlaps(segs, g))) return glob;
  }
  return undefined;
}

/** Each path that is guarded, with the glob that guards it, in input order. */
export function findGuardedPaths(paths: readonly string[], globs: readonly string[] | GlobSet): { path: string; glob: string }[] {
  const set = Array.isArray(globs) ? compileGlobSet(globs as readonly string[]) : (globs as GlobSet);
  const out: { path: string; glob: string }[] = [];
  for (const path of paths) {
    const glob = matchGuardrail(set, path);
    if (glob !== undefined) out.push({ path, glob });
  }
  return out;
}
