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

const forms = (s: string): string[] => [...new Set([s, s.normalize("NFC"), s.normalize("NFD")])];

/** The set the grader uses (spec 7.3, L41): every glob in its raw, NFC and NFD form, so `guardedInAnyForm` sees a path as the grader does. */
export function compileUnicodeSet(globs: readonly string[]): GlobSet {
  return compileGlobSet([...new Set(globs.flatMap(forms))]);
}

/** The first glob that guards the path in its raw, NFC or NFD form (the grader's rule, L41), or undefined. Throws ContractError `invalid_path` like `matchGuardrail`. */
export function guardedInAnyForm(set: GlobSet, path: string): string | undefined {
  for (const form of forms(path)) {
    const hit = matchGuardrail(set, form);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
