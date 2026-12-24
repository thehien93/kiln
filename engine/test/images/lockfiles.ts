import { readFileSync, readdirSync, existsSync } from "node:fs";
import { basename, join } from "node:path";

/** Every command word that can install or fetch a package of npm. A word on this list is allowed in exactly two forms (see `commandProblems`). */
const TOOLS = new Set(["npm", "npx", "pnpm", "pnpx", "yarn", "corepack", "bun", "bunx"]);
const NPM_CI_FORMS = ["npm ci --no-fund --no-audit", "npm ci --ignore-scripts --no-fund --no-audit"];
const PROBE = "pnpm --version >/dev/null";
const REBUILD = /^npm rebuild (@[a-z0-9-]+\/[a-z0-9-]+) --no-fund --no-audit$/;
const BIN_DIR = "/opt/kiln-npm/node_modules/.bin/";

/** The instructions of a Dockerfile as single lines: comments dropped, `\`-continued lines joined. */
export function instructions(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const raw of text.split("\n")) {
    if (cur === "" && /^\s*#/.test(raw)) continue;
    const line = raw.replace(/\s+$/, "");
    if (line.endsWith("\\")) {
      cur += `${line.slice(0, -1)} `;
      continue;
    }
    cur += line;
    if (cur.trim() !== "") out.push(cur.trim());
    cur = "";
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out;
}

/** The commands of one RUN line: split at `;`, `&&`, `||`, `|`, `$(`, backtick, and the quotes of `sh -c "..."`. */
const segments = (run: string): string[] => run.split(/&&|\|\||[;|`\n]|\$\(|\(|\)|["']/).map((s) => s.trim()).filter((s) => s !== "");

/**
 * Allow-list (L23): in a RUN line, a word that names a package tool may appear only as
 * (a) the whole command `npm ci [--ignore-scripts] --no-fund --no-audit`, or `npm rebuild <one scoped package> --no-fund --no-audit`, or (b) a path argument of `ln -s` that points into /opt/kiln-npm/node_modules/.bin/.
 * Anything else (`npm install -g x`, `npx x`, `pnpm add`, `corepack prepare`, `sh -c "npm i x"`, `env npm install`) is a problem.
 */
export function commandProblems(dockerfile: string): string[] {
  const problems: string[] = [];
  for (const line of instructions(dockerfile)) {
    const m = /^RUN\s+(.*)$/is.exec(line);
    if (m === null) continue;
    for (const seg of segments(m[1] as string)) {
      const words = seg.split(/\s+/);
      if (!words.some((w) => TOOLS.has(basename(w)))) continue;
      const isLink = words[0] === "ln" && words[1] === "-s" && words.length === 4 && (words[2] as string).startsWith(BIN_DIR) && TOOLS.has(basename(words[2] as string));
      if (!NPM_CI_FORMS.includes(seg) && !REBUILD.test(seg) && seg !== PROBE && !isLink) problems.push(`not allowed: ${JSON.stringify(seg.slice(0, 120))}`);
    }
  }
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

/** Every Dockerfile at any depth under `root`. */
export function dockerfiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name === "Dockerfile" || e.name.startsWith("Dockerfile.")) out.push(join(dir, e.name));
    }
  };
  walk(root);
  return out.sort();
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

/** All problems of one Dockerfile: its commands, and, when it runs `npm ci`, the lockfile it copies. */
export function imageProblems(dockerfilePath: string): string[] {
  const text = readFileSync(dockerfilePath, "utf8");
  const dir = join(dockerfilePath, "..");
  const ignore = join(dir, ".dockerignore");
  const problems = [...commandProblems(text), ...ignoredCopies(text, existsSync(ignore) ? readFileSync(ignore, "utf8") : undefined)];
  const uses = instructions(text).some((l) => /^RUN\s.*\bnpm ci\b/is.test(l));
  if (!uses) return problems;
  const copy = instructions(text).find((l) => /^COPY\s+npm\/package\.json\s+npm\/package-lock\.json\s+(\S+)\/$/.test(l));
  if (copy === undefined) return [...problems, "npm ci without `COPY npm/package.json npm/package-lock.json <dir>/`"];
  const dest = /(\S+)\/$/.exec(copy)?.[1] as string;
  if (!instructions(text).some((l) => l.includes(`cd ${dest};`) && NPM_CI_FORMS.some((f) => l.includes(f)))) problems.push(`npm ci does not run in ${dest}, where the lockfile is copied`);
  const lock = join(dir, "npm/package-lock.json");
  const pkg = join(dir, "npm/package.json");
  if (!existsSync(lock) || !existsSync(pkg)) return [...problems, "npm/package.json or npm/package-lock.json is missing"];
  const lockText = readFileSync(lock, "utf8");
  const scripts = installScripts(lockText);
  const ignoring = instructions(text).some((l) => l.includes("npm ci --ignore-scripts"));
  const rebuilt = rebuilds(text);
  if (!ignoring) problems.push("npm ci without --ignore-scripts: every install script of the lockfile would run at build time");
  if (rebuilt.includes("@anthropic-ai/claude-code") && !text.includes("claude --version")) problems.push("claude-code is rebuilt but the build does not check `claude --version`");
  if (ignoring && JSON.stringify(rebuilt) !== JSON.stringify(scripts)) problems.push(`packages with an install script: ${JSON.stringify(scripts)}, rebuilt by name: ${JSON.stringify(rebuilt)}`);
  if (!ignoring && rebuilt.length > 0) problems.push("npm rebuild without --ignore-scripts");
  return [...problems, ...lockProblems(lockText, readFileSync(pkg, "utf8"))];
}
