import { posix } from "node:path";
import type { Listing } from "../grader/tree.ts";

/** Hops through links (a link on the way, a parent that is a link, a chain) before a path is called a loop. */
export const MAX_LINK_HOPS = 16;
const REGULAR = new Set(["100644", "100755"]);

export type LinkVerdict =
  /** The link ends at a guarded regular file, or at a directory of nothing but guarded regular files, inside the tree: its content is bound. */
  | { kind: "bound" }
  /** The link leaves the repository (absolute, or `..` above the root): it is not created in the grading checkout and its name must stay absent. */
  | { kind: "absent" }
  | { kind: "refuse"; why: string };

type Resolved = { kind: "outside" } | { kind: "loop" } | { kind: "at"; path: string };

/**
 * Walks `target` from the directory of `from` through the tree listing only (never a container, never a disk), component by
 * component. A link met on the way, final or parent, is replaced by its own target and counts as a hop.
 */
async function resolve(listing: Listing, from: string, target: string, read: (oid: string) => Promise<string>): Promise<Resolved> {
  if (target.startsWith("/")) return { kind: "outside" };
  const done: string[] = posix.dirname(from) === "." ? [] : posix.dirname(from).split("/");
  let queue = target.split("/");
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
    const entry = listing.get(done.join("/"));
    if (entry?.mode !== "120000") continue;
    if (++hops > MAX_LINK_HOPS) return { kind: "loop" };
    const next = await read(entry.oid);
    if (next.startsWith("/")) return { kind: "outside" };
    done.pop();
    queue = [...next.split("/"), ...queue];
  }
  return { kind: "at", path: done.join("/") };
}

/**
 * The rule for a symlink whose name is guarded (L87-style: it looks only at the graded tree):
 * 1. it ends, through any chain of links within MAX_LINK_HOPS, at a guarded regular file, or at a directory whose every entry is a
 *    guarded regular file: `bound`, kept as a link, its content is the guarded content;
 * 2. it leaves the repository: `absent`, unless its name is a manifest (a missing manifest changes what is installed: refused);
 * 3. anything else (ends at an unguarded file, a missing path, a submodule, a loop, a link below a directory): `refuse`.
 */
export async function classifyGuardedLink(path: string, target: string, listing: Listing, guarded: (p: string) => boolean, isManifest: boolean, read: (oid: string) => Promise<string>): Promise<LinkVerdict> {
  const r = await resolve(listing, path, target, read);
  if (r.kind === "loop") return { kind: "refuse", why: `a guardrail symlink that loops (more than ${MAX_LINK_HOPS} hops)` };
  if (r.kind === "outside") return isManifest ? { kind: "refuse", why: "a manifest that is a symlink out of the repository (a missing manifest would change what is installed)" } : { kind: "absent" };
  const entry = listing.get(r.path);
  if (entry !== undefined) {
    if (entry.mode === "160000") return { kind: "refuse", why: "a guardrail symlink that ends at a submodule" };
    return REGULAR.has(entry.mode) && guarded(r.path) ? { kind: "bound" } : { kind: "refuse", why: "a guardrail symlink that ends at a file that is not guarded" };
  }
  if (r.path === "") return { kind: "refuse", why: "a guardrail symlink to the root of the repository" };
  const below = [...listing].filter(([p]) => p.startsWith(`${r.path}/`));
  if (below.length === 0) return { kind: "refuse", why: "a guardrail symlink to a path that does not exist" };
  const bad = below.find(([p, e]) => !REGULAR.has(e.mode) || !guarded(p));
  return bad === undefined ? { kind: "bound" } : { kind: "refuse", why: `a guardrail symlink to a directory that holds an entry that is not a guarded regular file: ${JSON.stringify(bad[0].slice(0, 100))}` };
}
