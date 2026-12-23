import { ContractError } from "../contract/errors.ts";
import { baseProjectGuardrails } from "../grader/build.ts";
import { manifestRule } from "../grader/manifest.ts";
import { listTree, writeListing } from "../grader/tree.ts";
import type { Listing } from "../grader/tree.ts";
import { KIT_DIR, compileGlobSet, loadGuardrailPaths, matchGuardrail } from "../guardrails/index.ts";
import type { GlobSet } from "../guardrails/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { ExportRejectedError } from "./errors.ts";
import { exportTreeObject } from "./export.ts";
import { showCapped } from "./show.ts";
import { linkClassifier } from "./guarded-links.ts";
import { MAX_LINKS, readLinkTargets } from "./link-targets.ts";
import { MAX_GUARD_MOUNT_BYTES, guardMountsBytes } from "./mount-budget.ts";
import type { Export, ExportOptions } from "./export.ts";

/**
 * Most guardrail files that are bind-mounted one by one. More is refused: a head cannot make the container spec unbounded.
 * The count alone does not bound the command line: the names are the head's and each mount holds its path twice, so the bytes are
 * capped too (`MAX_GUARD_MOUNT_BYTES`, in `mount-budget.ts`, with the argument for the number).
 */
export const MAX_GUARDED_FILES = 2048;
/** Lines of `notes` kept: the rest is only counted. */
export const MAX_NOTES = 20;
const REGULAR = new Set(["100644", "100755"]);
/** What `docker create --mount` cannot carry (core `BAD_PATH`). A guarded file with such a name cannot be mounted, so the head is refused. */
export const UNMOUNTABLE = /[,"\n\r\0]/;

export interface GraderFilesInput {
  project: ProjectGit;
  /** The commit that is graded: the grader tree (base run) or the head (branch run). */
  sha: string;
  /** Extra globs from the caller; they only add. */
  projectGuardrails?: readonly string[];
  kitDir?: string;
  export?: ExportOptions;
  /** The cap on the bytes of the mount arguments; default MAX_GUARD_MOUNT_BYTES. A caller can only lower it. */
  maxMountBytes?: number;
  /** The cap on guardrail files; default MAX_GUARDED_FILES. A caller can only lower it. */
  maxFiles?: number;
}

export interface GraderFiles {
  /** Everything the integrity check and the per-file mounts need to know about the guarded paths of this commit. */
  globs: GlobSet;
  /** Repo-relative paths of the guardrail files and manifests of this commit, all regular files. Sorted. */
  paths: string[];
  /** The part of `paths` that matches a guardrail glob: these are bind-mounted read-only. Manifests are only compared (spec 7.4: an install may have to write one). */
  mounts: string[];
  /** Every symlink of the commit's checkout (those graded as absent are not in it) with the base64 of its target: a link that is not here, or points elsewhere, was made or changed after the export. */
  linkTargets: ReadonlyMap<string, string>;
  /** For each bound guardrail link, every path its resolution went through (links, parent directories, the end). None may be one that the engine empties. */
  chains: ReadonlyMap<string, readonly string[]>;
  /** Directories that a bound link ends at: nothing may be added to them. */
  sealedDirs: readonly string[];
  /** Guardrail-named symlinks whose content is bound (they end at guarded files of the tree): path to base64 of the target. Kept as links, not mounted; the integrity check requires the same target. */
  guardedLinks: ReadonlyMap<string, string>;
  /** Guardrail-named symlinks that leave the repository: path to target. Not created in the grading checkout; the name must stay absent. */
  absent: ReadonlyMap<string, string>;
  /** The listing of the commit without `absent`, as a tree, when there is any; the checkout is exported from it. */
  checkoutTree: string | undefined;
  /** One short line per name graded as absent, at most MAX_NOTES (the count of all of them is `absent.size`). Names are shown as in `show`. */
  notes: string[];
  /** Export of only `paths`: what `/grader` holds. Empty tree when there is none. */
  files: Export;
}

/** Is this path guarded by a glob, or is it a manifest (spec 7.3: `/grader` holds the manifests of the graded version too)? */
export function isGuarded(globs: GlobSet, path: string): boolean {
  return matchGuardrail(globs, path) !== undefined || isManifest(path);
}

const isManifest = (path: string): boolean => manifestRule(path.slice(path.lastIndexOf("/") + 1)) !== undefined;

/** The matcher refuses a path with `..`, `~`, a backslash or NUL: it cannot be called unguarded, so the head is refused (as the grader tree does). */
function guardedOrRefuse(globs: GlobSet, path: string): boolean {
  try {
    return isGuarded(globs, path);
  } catch (e) {
    if (e instanceof ContractError) refuse("a path the guardrail matcher cannot read", path);
    throw e;
  }
}

/** The list in the commit is the head's text (for the branch run): a glob the matcher refuses is a verdict on the head, not a mistake of the caller. */
function projectList(globs: string[]): string[] {
  try {
    compileGlobSet(globs);
  } catch (e) {
    if (e instanceof ContractError) refuse(".kiln/guardrail-paths has a glob that is not supported", e.message);
    throw e;
  }
  return globs;
}

function refuse(what: string, path: string): never {
  throw new ExportRejectedError(`${what}: ${JSON.stringify(path.slice(0, 120))}`);
}

/**
 * Spec 7.4: the guardrail files of the graded version, read from engine.git and exported on their own (`/grader`).
 * The globs are the kit's, the project's (`.kiln/guardrail-paths` of THIS commit: base's for the grader tree,
 * the head's own for the branch run) and the caller's. A guarded path that is not a regular file (a symlink,
 * a submodule), a name that cannot be mounted, or too many files, is a refusal of the head (ExportRejectedError),
 * never a skipped file.
 */
export async function planGraderFiles(i: GraderFilesInput): Promise<GraderFiles> {
  const gitDir = i.project.engineGit;
  const listing: Listing = await listTree(gitDir, i.sha);
  const globs = compileGlobSet([...(await loadGuardrailPaths(i.kitDir ?? KIT_DIR)), ...projectList(await baseProjectGuardrails(gitDir, listing)), ...(i.projectGuardrails ?? [])]);
  const guarded: Listing = new Map();
  const mounts: string[] = [];
  const linkTargets = new Map<string, string>();
  const chains = new Map<string, readonly string[]>();
  const sealed = new Set<string>();
  const links = [...listing.values()].filter((e) => e.mode === "120000");
  if (links.length > MAX_LINKS) throw new ExportRejectedError(`the commit has ${links.length} symlinks, more than the ${MAX_LINKS} that are checked`);
  const targets = await readLinkTargets(gitDir, links.map((e) => e.oid));
  const classify = linkClassifier(listing, (p) => guardedOrRefuse(globs, p), async (oid) => targets.get(oid)!);
  const guardedLinks = new Map<string, string>();
  const absent = new Map<string, string>();
  for (const [path, entry] of [...listing].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const target = entry.mode === "120000" ? targets.get(entry.oid)! : "";
    if (entry.mode === "120000" && !guardedOrRefuse(globs, path)) {
      linkTargets.set(path, Buffer.from(target).toString("base64"));
      continue;
    }
    if (!guardedOrRefuse(globs, path)) continue;
    if (entry.mode === "120000") {
      const v = await classify(path, target, isManifest(path));
      if (v.kind === "refuse") refuse(v.why, path);
      if (v.kind === "absent") {
        absent.set(path, target);
        continue;
      }
      const b64 = Buffer.from(target).toString("base64");
      guardedLinks.set(path, b64);
      linkTargets.set(path, b64);
      chains.set(path, v.via);
      if (v.dir !== undefined) sealed.add(v.dir);
      continue;
    }
    if (!REGULAR.has(entry.mode)) refuse("a guardrail path is not a regular file (symlink or submodule)", path);
    if (UNMOUNTABLE.test(path)) refuse("a guardrail file has a name that cannot be mounted", path);
    guarded.set(path, entry);
    if (!isManifest(path) || matchGuardrail(globs, path) !== undefined) mounts.push(path);
  }
  const max = Math.min(i.maxFiles ?? MAX_GUARDED_FILES, MAX_GUARDED_FILES);
  if (guarded.size > max) throw new ExportRejectedError(`the commit has ${guarded.size} guardrail files, more than the ${max} that can be mounted`);
  const maxMountBytes = Math.min(i.maxMountBytes ?? MAX_GUARD_MOUNT_BYTES, MAX_GUARD_MOUNT_BYTES);
  const mountBytes = guardMountsBytes(mounts);
  if (mountBytes > maxMountBytes) throw new ExportRejectedError(`the guardrail mounts of the commit would need ${mountBytes} bytes of docker arguments, more than the ${maxMountBytes} that are allowed (${mounts.length} files; the names are too long or too many)`);
  const tree = await writeListing(gitDir, guarded);
  const checkoutTree = absent.size === 0 ? undefined : await writeListing(gitDir, new Map([...listing].filter(([p]) => !absent.has(p))));
  return { globs, paths: [...guarded.keys()], mounts, linkTargets, chains, guardedLinks, absent, checkoutTree, notes: [...absent].slice(0, MAX_NOTES).map(([p, t]) => `graded as absent: ${showCapped(p, 40, 44)} -> ${showCapped(t, 40, 44)}`), sealedDirs: [...sealed].sort(), files: await exportTreeObject(i.project, tree, i.export) };
}

/**
 * A guardrail file or manifest of the commit inside a path that the engine empties (writable_paths at step 4,
 * dependency_paths at step 1) cannot keep its bytes there: refuse the commit with that reason instead of letting the
 * run fail later with a message about modes or missing files.
 */
export function assertGuardedOutside(paths: readonly string[], emptied: readonly string[], what: string, lead = "a guardrail file is inside"): void {
  for (const p of paths) {
    const hit = emptied.find((e) => p === e || p.startsWith(`${e}/`));
    if (hit !== undefined) refuse(`${lead} ${what} ${JSON.stringify(hit)}, which the engine empties; move one of them`, p);
  }
}

/**
 * Every path that a bound guardrail link went through must stay what the tree says. A path that the engine empties (writable_paths,
 * dependency_paths) cannot, and neither can a link or directory ABOVE one: the engine swaps it for a real directory. Refused, with the link named.
 */
export function assertChainOutside(link: string, via: readonly string[], emptied: readonly string[], what: string): void {
  for (const p of via) {
    const hit = emptied.find((e) => p === e || p.startsWith(`${e}/`) || e.startsWith(`${p}/`));
    if (hit !== undefined) refuse(`the guardrail symlink ${JSON.stringify(link.slice(0, 100))} is bound through a path that is, or is above, ${what} ${JSON.stringify(hit)}, which the engine empties; move one of them`, p);
  }
}
