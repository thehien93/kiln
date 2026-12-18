import { GraderError } from "./errors.ts";
import { runGit } from "../git/index.ts";

export interface Entry {
  mode: string;
  oid: string;
}
/** Every non-directory entry of a tree, by path. Symlinks and submodules are entries too and are never followed. */
export type Listing = Map<string, Entry>;

const MAX_LISTING_BYTES = 64 * 1024 * 1024;
const STRICT = new TextDecoder("utf-8", { fatal: true });

/** `git ls-tree -r` of a commit. A name that is not valid UTF-8 cannot be matched against a glob safely: refuse it. */
export async function listTree(gitDir: string, commit: string): Promise<Listing> {
  const r = await runGit(["ls-tree", "-r", "-z", "--full-tree", commit], { gitDir, maxOutputBytes: MAX_LISTING_BYTES });
  const out: Listing = new Map();
  const buf = r.stdout;
  for (let start = 0; start < buf.length; ) {
    let end = buf.indexOf(0, start);
    if (end < 0) end = buf.length;
    const rec = buf.subarray(start, end);
    start = end + 1;
    const tab = rec.indexOf(9);
    const head = tab < 0 ? undefined : /^(\d{6}) (blob|commit) ([0-9a-f]{40})$/.exec(rec.subarray(0, tab).toString("latin1"));
    if (head === null || head === undefined) throw new GraderError("bad_listing", "unexpected ls-tree record");
    let path: string;
    try {
      path = STRICT.decode(rec.subarray(tab + 1));
    } catch {
      throw new GraderError("invalid_path", "a path in the tree is not valid UTF-8");
    }
    out.set(path, { mode: head[1]!, oid: head[3]! });
  }
  return out;
}

export async function readBlob(gitDir: string, oid: string, maxBytes: number): Promise<Buffer> {
  return (await runGit(["cat-file", "blob", oid], { gitDir, maxOutputBytes: maxBytes })).stdout;
}

export async function writeBlob(gitDir: string, bytes: Uint8Array): Promise<string> {
  return (await runGit(["hash-object", "-w", "--stdin"], { gitDir, input: bytes })).stdout.toString().trim();
}

interface Dir {
  files: Map<string, Entry>;
  dirs: Map<string, Dir>;
}

/** A path under a file, or a file where a directory is needed: git cannot hold both. */
function assertNoConflict(listing: Listing): void {
  for (const path of listing.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (listing.has(parts.slice(0, i).join("/"))) throw new GraderError("path_conflict", `both a file and a directory named ${parts.slice(0, i).join("/")}`);
    }
  }
}

async function writeDir(gitDir: string, dir: Dir): Promise<string> {
  const lines: Buffer[] = [];
  for (const [name, e] of dir.files) lines.push(Buffer.from(`${e.mode} ${e.mode === "160000" ? "commit" : "blob"} ${e.oid}\t${name}\0`));
  for (const [name, sub] of dir.dirs) lines.push(Buffer.from(`040000 tree ${await writeDir(gitDir, sub)}\t${name}\0`));
  const r = await runGit(["mktree", "-z", "--missing"], { gitDir, input: Buffer.concat(lines) });
  return r.stdout.toString().trim();
}

/** Write the listing as nested trees in `gitDir` and return the root tree id. Only git plumbing, no work tree. */
export async function writeListing(gitDir: string, listing: Listing): Promise<string> {
  assertNoConflict(listing);
  const root: Dir = { files: new Map(), dirs: new Map() };
  for (const [path, entry] of listing) {
    const parts = path.split("/");
    let node = root;
    for (const p of parts.slice(0, -1)) {
      let next = node.dirs.get(p);
      if (next === undefined) node.dirs.set(p, (next = { files: new Map(), dirs: new Map() }));
      node = next;
    }
    node.files.set(parts.at(-1)!, entry);
  }
  return await writeDir(gitDir, root);
}
