import type { ContractIssue } from "./errors.ts";

export const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*#(?![a-z0-9._-]*-v[0-9]+(@v[0-9]+)?$)[a-z0-9._-]+(@v[0-9]+)?$/;
export const STEP_ID_PATTERN = /^plan#[1-9][0-9]*$/;
export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// C0 (incl. newline), DEL, C1, and the Unicode line/paragraph separators.
const CONTROL_ONE_LINE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
// Free text may hold newlines and tabs, nothing else from the same set.
const CONTROL_FREE_TEXT = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/;

export function hasControl(s: string, allowNewline: boolean): boolean {
  return (allowNewline ? CONTROL_FREE_TEXT : CONTROL_ONE_LINE).test(s);
}

const GLOB_CHARS = /[*?[\]{}!]/;

/** Why `p` is not a relative path inside the repo, or undefined when it is. */
export function repoPathProblem(p: string, opts: { allowGlobChars: boolean }): string | undefined {
  if (p.trim() === "") return "must not be empty";
  if (hasControl(p, false)) return "must not contain control characters";
  if (p.includes("\\")) return "must use / separators, not backslashes";
  if (p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) return "must be relative to the repo root";
  const segs = p.split("/");
  if (segs.includes("..")) return "must not contain '..'";
  if (segs.every((s) => s === "" || s === ".")) return "must name a path below the repo root";
  if (!opts.allowGlobChars && GLOB_CHARS.test(p)) return "is a literal path: glob characters (* ? [ ] { } !) are not allowed";
  return undefined;
}

export function pathIssues(values: readonly string[], base: string, opts: { allowGlobChars: boolean }): ContractIssue[] {
  const out: ContractIssue[] = [];
  values.forEach((v, i) => {
    const message = repoPathProblem(v, opts);
    if (message !== undefined) out.push({ path: `${base}/${i}`, message });
  });
  return out;
}

/** Issues for every string under `value` that holds a forbidden control character. */
export function controlIssues(value: unknown, path: string, oneLine: (path: string) => boolean): ContractIssue[] {
  const out: ContractIssue[] = [];
  const walk = (v: unknown, at: string): void => {
    if (typeof v === "string") {
      if (hasControl(v, !oneLine(at))) out.push({ path: at, message: "must not contain control characters" });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}/${i}`));
    else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) walk(x, `${at}/${k}`);
  };
  walk(value, path);
  return out;
}
