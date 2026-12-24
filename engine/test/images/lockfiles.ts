import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const REBUILD = /^npm rebuild (@[a-z0-9-]+\/[a-z0-9-]+) --no-fund --no-audit$/;
const ALLOWED = new Set(["FROM", "ARG", "WORKDIR", "USER", "COPY", "RUN", "ENV", "CMD", "ENTRYPOINT"]);
const PINNED = /@sha256:[0-9a-f]{64}$/;

/**
 * The instructions of a Dockerfile, normalised: comments dropped (also inside a continued instruction), `\`-continued lines joined,
 * the body of a heredoc (`<<EOF ... EOF`) kept inside its instruction, runs of white space made one space.
 */
export function instructions(text: string): string[] {
  const out: string[] = [];
  const lines = text.split("\n");
  let cur = "";
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    if (/^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s+$/, "");
    cur += line.endsWith("\\") ? `${line.slice(0, -1)} ` : line;
    if (line.endsWith("\\")) continue;
    for (const m of cur.matchAll(/<<-?\s*(["']?)([A-Za-z_][\w]*)\1/g)) {
      const end = m[2] as string;
      cur += "\n";
      while (i + 1 < lines.length) {
        const body = lines[++i] as string;
        cur += `${body}\n`;
        if (body.trim() === end) break;
      }
    }
    if (cur.trim() !== "") out.push(cur.trim().replace(/[ \t]+/g, " "));
    cur = "";
  }
  if (cur.trim() !== "") out.push(cur.trim().replace(/[ \t]+/g, " "));
  return out;
}

/** The commands of one instruction: split at `;`, `&&`, `||`, `|` and newlines. */
const segments = (run: string): string[] => run.split(/&&|\|\||[;|\n]/).map((x) => x.trim()).filter((x) => x !== "");

/** Parser directives (`# syntax=`, `# escape=`, `# check=`): they change what a build runs and are refused unless the image lists them. */
export const directives = (text: string): string[] => text.split("\n").filter((l) => /^\s*#\s*(syntax|escape|check)\s*=/i.test(l)).map((l) => l.trim());

export interface KnownImage {
  /** The exact RUN instructions, normalised, in order. Any other RUN is a problem, whatever tool it uses. */
  runs: string[];
  /** Install-script packages of the lockfile next to it, rebuilt by name. Undefined: the image has no lockfile. */
  scripts?: string[];
  /** Why this file is allowed to break the rules of the others. */
  exception?: string;
  directives?: string[];
}

/** Everything that a Dockerfile does except RUN: FROM pins, ADD, COPY --from, ONBUILD, directives. */
export function structureProblems(text: string, known: KnownImage): string[] {
  const problems: string[] = [];
  const ins = instructions(text);
  for (const d of directives(text)) if (!(known.directives ?? []).includes(d)) problems.push(`parser directive not listed: ${d}`);
  const lines = text.split("\n");
  for (let i = 0; i + 1 < lines.length; i++) {
    if (/^\s*#/.test(lines[i] as string)) continue;
    if ((lines[i] as string).replace(/\s+$/, "").endsWith("\\") && /^\s*(#.*)?$/.test(lines[i + 1] as string)) problems.push(`a blank or comment line inside a continued instruction (line ${i + 2})`);
  }
  const args = new Map<string, string>();
  const stages = new Set<string>();
  let seenFrom = false;
  for (const l of ins) {
    const word = (l.split(" ")[0] as string).toUpperCase();
    if (!ALLOWED.has(word)) problems.push(`instruction not allowed: ${l.slice(0, 100)}`);
    if (word === "ARG" && !seenFrom) {
      const m = /^ARG (\w+)=(\S+)$/i.exec(l);
      if (m !== null) args.set(m[1] as string, m[2] as string);
    } else if (word === "FROM") {
      seenFrom = true;
      const m = /^FROM (?:--\S+ )*(\S+)(?: AS (\S+))?$/i.exec(l);
      if (m === null) { problems.push(`FROM not understood: ${l.slice(0, 100)}`); continue; }
      const image = (m[1] as string).replace(/\$\{?(\w+)\}?/g, (_, n: string) => args.get(n) ?? "$UNSET");
      if (!stages.has(m[1] as string) && known.exception === undefined && !PINNED.test(image)) problems.push(`FROM is not pinned by @sha256:<64 hex>: ${l.slice(0, 100)}`);
      if (m[2] !== undefined) stages.add(m[2]);
    } else if (word === "ONBUILD") problems.push(`ONBUILD is refused: ${l.slice(0, 100)}`);
    else if (word === "ADD") problems.push(`ADD is refused (it can fetch a URL or unpack): ${l.slice(0, 100)}`);
    else if (word === "COPY") {
      const from = /^COPY (?:--\S+ )*--from=(\S+)/i.exec(l)?.[1];
      if (from !== undefined && !stages.has(from)) problems.push(`COPY --from an image that is not an earlier stage: ${l.slice(0, 100)}`);
    }
  }
  const runs = ins.filter((l) => /^RUN\b/i.test(l)).map((l) => l.replace(/^RUN /i, ""));
  for (const r of runs) if (!known.runs.includes(r)) problems.push(`RUN not on the list of this image: ${JSON.stringify(r.slice(0, 160))}`);
  for (const r of known.runs) if (!runs.includes(r)) problems.push(`RUN on the list but not in the Dockerfile: ${JSON.stringify(r.slice(0, 80))}`);
  return problems;
}

type Lock = { lockfileVersion?: number; packages?: Record<string, { version?: string; integrity?: string; resolved?: string; link?: boolean }> };
type Pkg = { dependencies?: Record<string, string> };

/** A lockfile in which every package has a sha512 integrity hash, comes from the registry, and every direct dependency is exact and locked. */
export function lockProblems(lockText: string, pkgText: string): string[] {
  const problems: string[] = [];
  const lock = JSON.parse(lockText) as Lock;
  const pkg = JSON.parse(pkgText) as Pkg;
  if ((lock.lockfileVersion ?? 0) < 3) problems.push("lockfileVersion is below 3");
  const entries = Object.entries(lock.packages ?? {}).filter(([k]) => k !== "");
  if (entries.length === 0) problems.push("the lockfile has no package");
  for (const [k, v] of entries) {
    if (!/^sha512-[A-Za-z0-9+/]{80,}={0,2}$/.test(v.integrity ?? "")) problems.push(`${k} has no sha512 integrity hash`);
    if (v.link === true || (v.resolved !== undefined && !v.resolved.startsWith("https://registry.npmjs.org/"))) problems.push(`${k} does not come from the registry`);
  }
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    if (!/^\d+\.\d+\.\d+$/.test(range)) problems.push(`${name} is not an exact version: ${range}`);
    if (lock.packages?.[`node_modules/${name}`]?.version !== range) problems.push(`${name} is not locked at ${range}`);
  }
  return problems;
}

/** The packages of a lockfile that have an install script (`hasInstallScript`), sorted. */
export function installScripts(lockText: string): string[] {
  const lock = JSON.parse(lockText) as Lock & { packages: Record<string, { hasInstallScript?: boolean }> };
  return Object.entries(lock.packages).filter(([, v]) => v.hasInstallScript === true).map(([k]) => k.replace(/^node_modules\//, "")).sort();
}

/** The packages that a Dockerfile rebuilds by name (the only install scripts that run when `npm ci --ignore-scripts` is used), sorted. */
export function rebuilds(dockerfile: string): string[] {
  return instructions(dockerfile).flatMap((l) => segments(l).map((s) => REBUILD.exec(s)?.[1])).filter((n): n is string => n !== undefined).sort();
}

/** A COPY source that a `.dockerignore` of the image (an allow-list: `*` then `!path`) leaves out of the build context: the build fails with "not found". */
export function ignoredCopies(dockerfile: string, dockerignore: string | undefined): string[] {
  if (dockerignore === undefined) return [];
  const allowed = new Set(dockerignore.split("\n").filter((l) => l.startsWith("!")).map((l) => l.slice(1).trim()));
  const out: string[] = [];
  for (const l of instructions(dockerfile)) {
    const m = /^COPY\s+(.*)$/is.exec(l);
    if (m === null || /^--/.test(m[1] as string)) continue;
    const words = (m[1] as string).split(/\s+/);
    for (const src of words.slice(0, -1)) if (!allowed.has(src)) out.push(`COPY source ${src} is not allowed by .dockerignore`);
  }
  return out;
}

/** Files of the repo that are, or look like, an image definition: a name with dockerfile/containerfile in any case, or (under kit/) a file that starts with FROM. */
export function findImageFiles(root: string, tracked: readonly string[]): string[] {
  return tracked.filter((p) => {
    if (/dockerfile|containerfile/i.test(p.slice(p.lastIndexOf("/") + 1))) return true;
    if (!p.startsWith("kit/")) return false;
    try {
      const first = readFileSync(join(root, p), "utf8").slice(0, 4096).split("\n").find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
      return first !== undefined && /^\s*FROM\s/i.test(first);
    } catch {
      return false;
    }
  }).sort();
}

export interface FileEntry { path: string; mode: string }

/** The tracked files with their git mode (`git ls-files -s`), or, for a planted directory, every file with the mode of the file system. */
export function trackedEntries(root: string, planted = false): FileEntry[] {
  if (!planted) {
    return execFileSync("git", ["ls-files", "-s", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((r) => r !== "").map((r) => ({ mode: r.slice(0, 6), path: r.slice(r.indexOf("\t") + 1) }));
  }
  return trackedFiles(root, true).map((path) => {
    const st = lstatSync(join(root, path));
    return { path, mode: st.isSymbolicLink() ? "120000" : st.mode & 0o111 ? "100755" : "100644" };
  });
}

/** The tracked files of the repo (git ls-files), or every file of a planted directory. */
export function trackedFiles(root: string, planted = false): string[] {
  if (!planted) return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((p) => p !== "");
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
      else out.push(p);
    }
  };
  walk("");
  return out;
}

/** All problems of a repo: unknown image files, and for each known one its structure, its RUN list and (when it has one) its lockfile. */
export function repoProblems(root: string, tracked: readonly string[], knownImages: Record<string, KnownImage>): string[] {
  const problems: string[] = [];
  for (const f of findImageFiles(root, tracked)) {
    const known = knownImages[f];
    if (known === undefined) {
      problems.push(`${f}: an image file that is not on the list of known images`);
      continue;
    }
    const text = readFileSync(join(root, f), "utf8");
    problems.push(...structureProblems(text, known).map((p) => `${f}: ${p}`));
    if (known.scripts !== undefined) problems.push(...npmProblems(root, f, text, known.scripts).map((p) => `${f}: ${p}`));
  }
  for (const f of Object.keys(knownImages)) if (!tracked.includes(f)) problems.push(`${f}: known image that is not in the repo`);
  return problems;
}

function npmProblems(root: string, f: string, text: string, scripts: string[]): string[] {
  const dir = join(root, f, "..");
  const problems: string[] = [...ignoredCopies(text, existsSync(join(dir, ".dockerignore")) ? readFileSync(join(dir, ".dockerignore"), "utf8") : undefined)];
  const ins = instructions(text);
  if (!ins.some((l) => /^COPY npm\/package\.json npm\/package-lock\.json \S+\/$/.test(l))) problems.push("npm ci without `COPY npm/package.json npm/package-lock.json <dir>/`");
  if (!ins.some((l) => l.includes("npm ci --ignore-scripts --no-fund --no-audit"))) problems.push("npm ci without --ignore-scripts");
  const rebuilt = rebuilds(text);
  if (JSON.stringify(rebuilt) !== JSON.stringify([...scripts].sort())) problems.push(`rebuilt by name: ${JSON.stringify(rebuilt)}, pinned install scripts: ${JSON.stringify(scripts)}`);
  const lock = join(dir, "npm/package-lock.json");
  const pkg = join(dir, "npm/package.json");
  if (!existsSync(lock) || !existsSync(pkg)) return [...problems, "npm/package.json or npm/package-lock.json is missing"];
  const lockText = readFileSync(lock, "utf8");
  const found = installScripts(lockText);
  if (JSON.stringify(found) !== JSON.stringify([...scripts].sort())) problems.push(`lockfile packages with an install script: ${JSON.stringify(found)}, pinned: ${JSON.stringify(scripts)}`);
  if (rebuilt.includes("@anthropic-ai/claude-code") && !text.includes("claude --version")) problems.push("claude-code is rebuilt but the build does not check `claude --version`");
  return [...problems, ...lockProblems(lockText, readFileSync(pkg, "utf8"))];
}

export type HashTable = Record<string, { sha256: string; mode: string }>;
export const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * The first check, and the one that does not depend on a parser: every tracked file under kit/images/ and every listed file is in the table with the
 * sha256 of its exact bytes and its git mode. A changed, new or missing file, a symlink or a changed mode is a problem.
 */
export function hashProblems(root: string, entries: readonly FileEntry[], table: HashTable): string[] {
  const how = "read the diff, check it against the rules of engine/test/images/lockfiles.test.ts, then update the hash in image-hashes.ts in the same PR";
  const problems: string[] = [];
  const watched = entries.filter((e) => e.path.startsWith("kit/images/") || e.path in table);
  for (const e of watched) {
    const want = table[e.path];
    if (want === undefined) problems.push(`${e.path}: new file under kit/images/ (${how})`);
    else if (e.mode !== want.mode) problems.push(`${e.path}: mode ${e.mode}, listed ${want.mode} (${how})`);
    else if (sha256(join(root, e.path)) !== want.sha256) problems.push(`${e.path}: bytes changed (${how})`);
  }
  for (const f of Object.keys(table)) if (!watched.some((e) => e.path === f)) problems.push(`${f}: listed file is missing`);
  return problems;
}
