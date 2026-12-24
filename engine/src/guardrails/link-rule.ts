import { posix } from "node:path";
import type { Listing } from "../grader/tree.ts";

/** A symlink target longer than this is refused (PATH_MAX on Linux is 4096). */
export const MAX_LINK_TARGET_BYTES = 4096;

/** Why the bytes of a link target cannot be a target (empty, NUL, not UTF-8), or undefined. Shared by the export and the import scan. */
export function linkTargetProblem(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return "is empty";
  if (bytes.includes(0)) return "holds a NUL byte";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "is not valid UTF-8";
  }
  return undefined;
}

/** Hops through links (a link on the way, a parent that is a link, a chain) before a path is called a loop. */
export const MAX_LINK_HOPS = 16;
const REGULAR = new Set(["100644", "100755"]);

/** A directory that a link ends at is looked through for at most this many entries: a head cannot make the check quadratic. */
export const MAX_DIR_SCAN = 2049;

export type LinkVerdict =
  /**
   * The link ends at a guarded regular file, or at a directory of nothing but guarded regular files, inside the tree: its content is bound.
   * `via` is every path the resolution went through (each link, each parent directory, the end): none of them may be one that the
   * engine empties or that a step may rewrite. `end` is the path it ends at; `dir` is the end when it is a directory: nothing else may appear in it.
   */
  | { kind: "bound"; via: string[]; end: string; dir?: string }
  /** The link leaves the repository (absolute, or `..` above the root): it is not created in the grading checkout and its name must stay absent. */
  | { kind: "absent" }
  | { kind: "refuse"; why: string };

type Resolved = { kind: "outside" } | { kind: "loop" } | { kind: "at"; path: string; via: string[] };

/**
 * Walks `target` from the directory of `from` through the tree listing only (never a container, never a disk), component by
 * component. A link met on the way, final or parent, is replaced by its own target and counts as a hop.
 */
async function resolve(listing: Listing, from: string, target: string, read: (oid: string) => Promise<string>): Promise<Resolved> {
  if (target.startsWith("/")) return { kind: "outside" };
  const done: string[] = posix.dirname(from) === "." ? [] : posix.dirname(from).split("/");
  let queue = target.split("/");
  const via = new Set<string>();
  let hops = 0;
  while (queue.length > 0) {
    const part = queue[0]!;
    queue = queue.slice(1);
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (done.length === 0) return { kind: "outside" };
      done.pop();
      continue;
    }
    done.push(part);
    via.add(done.join("/"));
    const entry = listing.get(done.join("/"));
    if (entry?.mode !== "120000") continue;
    if (++hops > MAX_LINK_HOPS) return { kind: "loop" };
    const next = await read(entry.oid);
    if (next.startsWith("/")) return { kind: "outside" };
    done.pop();
    queue = [...next.split("/"), ...queue];
  }
  return { kind: "at", path: done.join("/"), via: [...via] };
}

type DirVerdict = { ok: true } | { ok: false; why: string };

/** The paths of a listing in code-unit order: everything below `d/` is one contiguous run, found by bisection. */
function below(sorted: readonly string[], d: string): string[] {
  const prefix = `${d}/`;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  const out: string[] = [];
  for (let i = lo; i < sorted.length && sorted[i]!.startsWith(prefix) && out.length < MAX_DIR_SCAN; i++) out.push(sorted[i]!);
  return out;
}

/**
 * The ONE rule for a symlink whose name is guarded, used by the export (verify/grader-files.ts) and by the import scan (scanTreeImports): it looks only at the tree:
 * 1. it ends, through any chain of links within MAX_LINK_HOPS, at a guarded regular file, or at a directory whose every entry is a
 *    guarded regular file: `bound`, kept as a link, its content is the guarded content;
 * 2. it leaves the repository: `absent`, unless its name is a manifest (a missing manifest changes what is installed: refused);
 * 3. anything else (ends at an unguarded file, a missing path, a submodule, a loop, a link below a directory): `refuse`.
 * The cost is bounded (L86): the listing is sorted once, a directory is looked through for at most MAX_DIR_SCAN entries and its
 * verdict is kept, so many links to one directory cost one scan.
 */
export function linkClassifier(listing: Listing, guarded: (p: string) => boolean, read: (oid: string) => Promise<string>): (path: string, target: string, isManifest: boolean) => Promise<LinkVerdict> {
  const sorted = [...listing.keys()].sort();
  const dirs = new Map<string, DirVerdict>();
  const lookThrough = (dir: string): DirVerdict => {
    const known = dirs.get(dir);
    if (known !== undefined) return known;
    const entries = below(sorted, dir);
    let v: DirVerdict;
    if (entries.length === 0) v = { ok: false, why: "a guardrail symlink to a path that does not exist" };
    else if (entries.length >= MAX_DIR_SCAN) v = { ok: false, why: `a guardrail symlink to a directory with more than ${MAX_DIR_SCAN - 1} entries` };
    else {
      const bad = entries.find((p) => !REGULAR.has(listing.get(p)!.mode) || !guarded(p));
      v = bad === undefined ? { ok: true } : { ok: false, why: `a guardrail symlink to a directory that holds an entry that is not a guarded regular file: ${JSON.stringify(bad.slice(0, 100))}` };
    }
    dirs.set(dir, v);
    return v;
  };
  return async (path, target, isManifest) => {
    const r = await resolve(listing, path, target, read);
    if (r.kind === "loop") return { kind: "refuse", why: `a guardrail symlink that loops (more than ${MAX_LINK_HOPS} hops)` };
    if (r.kind === "outside") return isManifest ? { kind: "refuse", why: "a manifest that is a symlink out of the repository (a missing manifest would change what is installed)" } : { kind: "absent" };
    const entry = listing.get(r.path);
    if (entry !== undefined) {
      if (entry.mode === "160000") return { kind: "refuse", why: "a guardrail symlink that ends at a submodule" };
      return REGULAR.has(entry.mode) && guarded(r.path) ? { kind: "bound", via: r.via, end: r.path } : { kind: "refuse", why: "a guardrail symlink that ends at a file that is not guarded" };
    }
    if (r.path === "") return { kind: "refuse", why: "a guardrail symlink to the root of the repository" };
    const d = lookThrough(r.path);
    return d.ok ? { kind: "bound", via: r.via, end: r.path, dir: r.path } : { kind: "refuse", why: d.why };
  };
}

/** One-off form of linkClassifier (it sorts the listing each call: use linkClassifier for many links). */
export const classifyGuardedLink = (path: string, target: string, listing: Listing, guarded: (p: string) => boolean, isManifest: boolean, read: (oid: string) => Promise<string>): Promise<LinkVerdict> => linkClassifier(listing, guarded, read)(path, target, isManifest);
