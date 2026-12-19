import { VerifyInputError } from "./errors.ts";

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Turn a command of project.yaml (`scripts/verify`, `make -f Makefile setup-install`) into an argument
 * array. Words are split on blanks; anything the shell would treat specially (quotes, `$`, `;`, `|`, `&`,
 * redirects, globs, backslash) is refused instead of being interpreted: the command is never given to a shell.
 */
export function commandArgv(command: string, what: string): string[] {
  const words = command.trim().split(/[ \t]+/).filter((w) => w !== "");
  if (words.length === 0) throw new VerifyInputError(`${what} command is empty`);
  for (const w of words) {
    if (!SAFE_WORD.test(w)) throw new VerifyInputError(`${what} command has a word that needs a shell: ${JSON.stringify(w.slice(0, 40))}`);
  }
  return words;
}

/**
 * writable_paths as relative directories: no empty, absolute, `.` or `..` parts, no .git, no mount-spec
 * characters, no duplicates and no path inside another one. A trailing slash is removed.
 */
export function normalizeWritablePaths(paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of paths) {
    const parts = raw.split("/").filter((p) => p !== "");
    const bad = raw.startsWith("/") || parts.length === 0 || parts.some((p) => p === "." || p === ".." || p.toLowerCase() === ".git" || !/^[A-Za-z0-9_@+=.-][A-Za-z0-9_@+=. -]*$/.test(p));
    if (bad) throw new VerifyInputError(`writable path is not acceptable: ${JSON.stringify(raw.slice(0, 80))}`);
    out.push(parts.join("/"));
  }
  const sorted = [...out].sort();
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    if (b === a || b.startsWith(`${a}/`)) throw new VerifyInputError(`writable paths overlap: ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
  }
  return out;
}

/**
 * A dependency path is emptied before the install and writable paths after the check (spec 7.4); a dependency path
 * that is, or lies inside, a writable path would be emptied again and verify would run without its dependencies.
 * (A writable path inside a dependency path, `node_modules/.cache`, is the normal case and is allowed.)
 */
export function assertDependencyOutsideWritable(dependency: readonly string[], writable: readonly string[]): void {
  for (const d of dependency) {
    const w = writable.find((x) => d === x || d.startsWith(`${x}/`));
    if (w !== undefined) throw new VerifyInputError(`dependency path ${JSON.stringify(d)} is inside writable path ${JSON.stringify(w)}, which is emptied after the install`);
  }
}

/** `kiln.verify` ids become part of container and volume names. */
export function assertVerifyId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{3,40}$/.test(id)) throw new VerifyInputError(`verifyId must match [a-z0-9][a-z0-9-]{3,40}: ${JSON.stringify(id.slice(0, 50))}`);
  return id;
}
