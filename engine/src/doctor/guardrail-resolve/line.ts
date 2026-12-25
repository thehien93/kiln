import { dataLines } from "../../guardrails/kit.ts";
import { sanitize } from "../../context/fence.ts";
import { compileUnicodeSet, guardedInAnyForm } from "../../guardrails/match.ts";

const MAX_LINE = 200;
const GLOB_OR_CONTROL = /[*?[\]{}\\\u0000-\u001f\u007f-\u009f\s]/;

/** A name that is safe to print in one line: no control, bidi or zero-width character, bounded. */
export function label(path: string): string {
  const clean = sanitize(path).replace(/[\u0000-\u001f\u007f]/g, "?");
  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

/** One UTF-16 unit of `?` for each unit that a glob, a list file or a terminal would read as something else. Widens the match, never narrows it. */
function escaped(path: string): string {
  let out = "";
  for (const ch of path) {
    const odd = sanitize(ch) !== ch || (GLOB_OR_CONTROL.test(ch) && ch !== " ");
    out += odd ? "?".repeat(ch.length) : ch;
  }
  if (out.startsWith("#") || out.startsWith("!") || out.startsWith(" ")) out = `?${out.slice(1)}`;
  if (out.endsWith(" ")) out = `${out.slice(0, -1)}?`;
  return out;
}

/**
 * The line to add to `.kiln/guardrail-paths` for a file or a folder, or undefined when it cannot be written exactly
 * (a root folder, a name that is too long to print whole, or a line that the real list parser and glob matcher do not
 * read back as guarding the path). Backslash is not supported by the glob syntax, so `?` stands for every odd unit.
 */
export function guardLine(path: string, dir: boolean): string | undefined {
  if (path === "" || path.startsWith("/") || path.split("/").includes("..")) return undefined;
  const line = dir ? `${escaped(path)}/**` : escaped(path);
  if (line.length > MAX_LINE) return undefined;
  try {
    const parsed = dataLines(line);
    if (parsed.length !== 1 || parsed[0] !== line) return undefined;
    const set = compileUnicodeSet(parsed);
    const probes = dir ? [`${path}/kiln-probe`, `${path}/kiln-probe-dir/kiln-probe`] : [path];
    return probes.every((p) => guardedInAnyForm(set, p) !== undefined) ? line : undefined;
  } catch {
    return undefined;
  }
}
