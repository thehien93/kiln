import { isDeepStrictEqual } from "node:util";
import { GitError, assertSha, changedPaths, readFileAt, runGit } from "../git/index.ts";
import { compileGlobSet, loadGuardrailPaths, matchGuardrail } from "../guardrails/index.ts";
import type { GlobSet } from "../guardrails/index.ts";
import { hasDuplicateKeys } from "../grader/manifest.ts";
import { isCiPath } from "../publish/ci-paths.ts";
import { lockfileReview } from "./oops-lock.ts";
import { PINNED_DIFF_FLAGS, PINNED_GLOBAL } from "../publish/diff-pins.ts";

/**
 * What the `oops` run may change (spec 4.4 allows "repair the environment" and names no file; this is the safe reading, an
 * ALLOWLIST: whatever it does not name is refused). Only the dependency versions of packages that are already declared, and the
 * lockfile that goes with them. The grading configuration, the guardrail files, CI, scripts and every other manifest field stay as they are.
 */
export const OOPS_LOCKFILES: ReadonlySet<string> = new Set(["pnpm-lock.yaml"]);
export const OOPS_MANIFESTS: ReadonlySet<string> = new Set(["package.json"]);
/** The only manifest fields whose values may differ, and only in the version of a name that was already there. */
export const OOPS_DEPENDENCY_FIELDS: readonly string[] = Object.freeze(["dependencies", "devDependencies", "optionalDependencies"]);
export const OOPS_MAX_PATHS = 20;
const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const REGULAR = "100644";
/** A registry version or range: no `file:`, `link:`, git, URL or workspace specifier, no tag, no alias. */
export const OOPS_VERSION = /^[\^~]?\d{1,9}(?:\.\d{1,9}){0,2}(?:-[0-9A-Za-z.-]{1,40})?$/;

export type OopsVerdict = { ok: true; paths: string[]; /** The packages the lockfile adds or changes, `name@version`, bounded: for the person who reads the event. */ packages: string[] } | { ok: false; why: string };

type Change = { path: string; status: string; oldMode: string; newMode: string; oldBlob: string; newBlob: string };

const refuse = (why: string): OopsVerdict => ({ ok: false, why });

/** Every change from `from` to `to`, gitlinks and unparsable entries included (they are refused, never skipped). */
async function changes(gitDir: string, from: string, to: string): Promise<Change[] | string> {
  const r = await runGit([...PINNED_GLOBAL, "diff-tree", "-r", "-z", "--raw", "--full-index", ...PINNED_DIFF_FLAGS, from, to, "--"], { gitDir, maxOutputBytes: 8 * 1024 * 1024 });
  const tokens = r.stdout.toString("utf8").split("\0");
  if (tokens.at(-1) === "") tokens.pop();
  const out: Change[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])\d*$/.exec(tokens[i] ?? "");
    const path = tokens[i + 1];
    if (m === null || path === undefined || path === "") return `an entry of the diff cannot be read: ${JSON.stringify((tokens[i] ?? "").slice(0, 80))}`;
    out.push({ path, status: m[5]!, oldMode: m[1]!, newMode: m[2]!, oldBlob: m[3]!, newBlob: m[4]! });
  }
  return out;
}

/** The guardrail globs of the kit plus the ones the project keeps at BASE (`.kiln/guardrail-paths`), as the grader reads them. */
export async function oopsGuardrails(gitDir: string, baseSha: string, kitDir?: string): Promise<GlobSet> {
  const kit = await loadGuardrailPaths(kitDir);
  let project: string[] = [];
  try {
    const text = (await readFileAt(gitDir, baseSha, ".kiln/guardrail-paths", { maxBytes: 1024 * 1024 })).toString("utf8");
    project = text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
  } catch (e) {
    if (!(e instanceof GitError) || e.code !== "GIT_FAILED") throw e; // the file is absent at base: only the kit's list
  }
  return compileGlobSet([...kit, ...project]);
}

const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const parseJson: (text: string) => unknown = JSON.parse;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parse(buf: Buffer): Record<string, unknown> | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    if (hasDuplicateKeys(text)) return undefined;
    const v = parseJson(text);
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The one manifest rule: same keys, every field equal except dependency versions of names that were there, each a registry version. */
function manifestProblem(before: Record<string, unknown>, after: Record<string, unknown>): string | undefined {
  if (!isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort())) return "it adds or removes a top-level field";
  for (const key of Object.keys(before)) {
    if (!OOPS_DEPENDENCY_FIELDS.includes(key)) {
      if (!isDeepStrictEqual(before[key], after[key])) return `it changes the field ${JSON.stringify(key.slice(0, 40))}`;
      continue;
    }
    const [b, a] = [before[key], after[key]];
    if (!isObj(b) || !isObj(a)) return `${key} is not an object`;
    if (!isDeepStrictEqual(Object.keys(b).sort(), Object.keys(a).sort())) return `it adds or removes a name in ${key}`;
    for (const name of Object.keys(a)) {
      const [x, y] = [b[name], a[name]];
      if (typeof x !== "string" || typeof y !== "string") return `${key} has a version that is not a string`;
      if (x !== y && !OOPS_VERSION.test(y)) return `${key}.${name.slice(0, 60)} is set to a specifier that is not a registry version`;
    }
  }
  return undefined;
}

async function blob(gitDir: string, sha: string, path: string): Promise<Buffer | string> {
  try {
    return await readFileAt(gitDir, sha, path, { maxBytes: MAX_BLOB_BYTES });
  } catch (e) {
    return `${JSON.stringify(path.slice(0, 80))} cannot be read (${e instanceof GitError ? e.code : "error"})`;
  }
}

type FileReview = { problem: string } | { packages: string[] };

/** The `package.json` that belongs to the importer `importer` of the lockfile at `lockPath`, at `sha`; undefined when there is none or the importer key leaves the project. */
async function manifestOfImporter(gitDir: string, sha: string, lockPath: string, importer: string, seen: Set<string>): Promise<Record<string, unknown> | undefined> {
  if (importer.split("/").some((x) => x === "" || x === ".." || (x === "." && importer !== ".")) || importer.includes("\\") || importer.startsWith("/")) return undefined;
  const dir = lockPath.includes("/") ? lockPath.slice(0, lockPath.lastIndexOf("/") + 1) : "";
  const path = importer === "." ? `${dir}package.json` : `${dir}${importer}/package.json`;
  const buf = await blob(gitDir, sha, path);
  if (typeof buf === "string") return undefined;
  const m = parse(buf);
  if (m !== undefined) seen.add(path);
  return m;
}

async function fileProblem(gitDir: string, from: string, to: string, c: Change, covered: Set<string>): Promise<FileReview> {
  const name = baseName(c.path);
  const manifest = OOPS_MANIFESTS.has(name);
  if (!manifest && !OOPS_LOCKFILES.has(name)) return { problem: "it is not a lockfile or a manifest" };
  const [before, after] = [await blob(gitDir, from, c.path), await blob(gitDir, to, c.path)];
  if (typeof before === "string") return { problem: before };
  if (typeof after === "string") return { problem: after };
  if (!manifest) {
    const r = await lockfileReview(before, after, (imp) => manifestOfImporter(gitDir, to, c.path, imp, covered));
    return r.problem === undefined ? { packages: r.packages } : { problem: r.problem };
  }
  const [b, a] = [parse(before), parse(after)];
  if (b === undefined || a === undefined) return { problem: "a manifest is not plain JSON that can be compared" };
  const why = manifestProblem(b, a);
  return why === undefined ? { packages: [] } : { problem: why };
}

/**
 * The check after the `oops` run, on the REAL diff `assignedSha..head` in engine.git (never on what the agent says it did).
 * Deterministic code, refuses by default. A diff with no change is refused too: nothing was repaired.
 */
export async function checkOopsDiff(i: { gitDir: string; assignedSha: string; head: string; guard: GlobSet }): Promise<OopsVerdict> {
  assertSha(i.assignedSha, "assignedSha");
  assertSha(i.head, "head");
  const list = await changes(i.gitDir, i.assignedSha, i.head);
  if (typeof list === "string") return refuse(list);
  // Two readers of the same diff must agree on the paths: a difference means one of them is blind to something.
  const names = (await changedPaths(i.gitDir, i.assignedSha, i.head)).slice().sort();
  if (!isDeepStrictEqual(names, list.map((c) => c.path).sort())) return refuse("the two readers of the diff disagree on the changed paths");
  if (list.length === 0) return refuse("the run changed nothing");
  if (list.length > OOPS_MAX_PATHS) return refuse(`the run changed ${list.length} files, more than ${OOPS_MAX_PATHS}`);
  const covered = new Set<string>();
  const packages: string[] = [];
  for (const c of list) {
    const shown = JSON.stringify(c.path.slice(0, 120));
    if (c.status !== "M" || c.oldMode !== REGULAR || c.newMode !== REGULAR) return refuse(`${shown}: only an edit of a regular file is allowed (status ${c.status}, mode ${c.oldMode} to ${c.newMode})`);
    if (matchGuardrail(i.guard, c.path) !== undefined) return refuse(`${shown} is a guardrail file`);
    if (isCiPath(c.path)) return refuse(`${shown} is a CI file`);
    const r = await fileProblem(i.gitDir, i.assignedSha, i.head, c, covered);
    if ("problem" in r) return refuse(`${shown}: ${r.problem}`);
    packages.push(...r.packages);
  }
  // A manifest that changed must belong to an importer of a lockfile that changed with it (and was compared with it above).
  for (const c of list) if (OOPS_MANIFESTS.has(baseName(c.path)) && !covered.has(c.path)) return refuse(`${JSON.stringify(c.path.slice(0, 120))}: a manifest changed without a lockfile importer that goes with it`);
  return { ok: true, paths: list.map((c) => c.path).sort(), packages: [...new Set(packages)].sort() };
}
