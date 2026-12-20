
/**
 * What changed in the evaluator's checkout, found without asking the checkout's own git (spec 6.3, 7.4 rule 6).
 * `git status` trusts the index, `skip-worktree` and `assume-unchanged` bits, `info/exclude`, `.gitignore`, a
 * filter and an fsmonitor hook that all live inside the checkout, so a clean status proves nothing about a tree
 * that a hostile process could touch. Here the expected files come from `git ls-tree` of engine.git, the actual
 * files from kiln-tree-walk.mjs (lstat, no links followed, content hashed as git hashes a blob), and the two are
 * compared by name, kind, execute bit and blob id.
 */
export type Violation = { path: string; why: "added" | "deleted" | "modified" | "mode" | "kind" | "special" };

type Want = { path: string; kind: "f" | "l"; exec: boolean; blob: string };
type Have = { path: string; kind: "f" | "l" | "o"; exec: boolean; blob: string };

export const MAX_WALK_RECORDS = 200_000;
const DIR_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** `git ls-tree -r -z --full-tree`: `<mode> <type> <sha>\t<path>\0`. Gitlinks (160000) hold no files. */
export function parseLsTree(buf: Buffer, linksAsFiles = false): Want[] {
  const out: Want[] = [];
  for (const rec of buf.toString("latin1").split("\0")) {
    if (rec === "") continue;
    const m = /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]{40})\t([\s\S]+)$/.exec(rec);
    if (m === null) throw new Error(`ls-tree record not understood: ${JSON.stringify(rec.slice(0, 80))}`);
    if (m[1] === "160000") continue;
    // With linksAsFiles (container.ts defangLinks) a link is expected as a regular file with the same blob id, never as a link.
    out.push({ path: m[4]!, kind: m[1] === "120000" && !linksAsFiles ? "l" : "f", exec: m[1] === "100755", blob: m[3]! });
  }
  return out;
}

/** The walker's output. A record the parser does not understand, or too many records, is an error: nothing is skipped. */
export function parseWalk(buf: Buffer): Have[] {
  const out: Have[] = [];
  const text = buf.toString("latin1");
  if (text !== "" && !text.endsWith("\0")) throw new Error("walk output is cut off");
  for (const rec of text.split("\0")) {
    if (rec === "") continue;
    if (out.length >= MAX_WALK_RECORDS) throw new Error("walk output has too many records");
    const m = /^([flo]) ([01]) ([0-9a-f]{40}|-) ([\s\S]+)$/.exec(rec);
    if (m === null) throw new Error(`walk record not understood: ${JSON.stringify(rec.slice(0, 80))}`);
    out.push({ kind: m[1] as Have["kind"], exec: m[2] === "1", blob: m[3]!, path: m[4]! });
  }
  return out;
}

/**
 * Names (relative, one top-level directory each) under which NEW files may appear, for example `test-results`.
 * One exact byte prefix: `Test-Results/`, `test-results-x/` or `test-results` as a file are not covered. Files
 * that are tracked in such a directory are still compared like any other.
 */
export function outputPrefixes(dirs: readonly string[]): string[] {
  return dirs.map((d) => {
    if (!DIR_NAME.test(d) || d === "." || d === ".." || d.toLowerCase() === ".git") throw new Error(`output folder is not a plain top-level name: ${JSON.stringify(d)}`);
    return `${d}/`;
  });
}

export function treeViolations(lsTree: Buffer, walk: Buffer, allowedDirs: readonly string[], linksAsFiles = false): Violation[] {
  const prefixes = outputPrefixes(allowedDirs);
  const want = new Map(parseLsTree(lsTree, linksAsFiles).map((w) => [w.path, w]));
  const have = new Map<string, Have>();
  for (const h of parseWalk(walk)) have.set(h.path, h);
  const out: Violation[] = [];
  const add = (path: string, why: Violation["why"]): void => void out.push({ path: show(path), why });
  for (const [path, w] of want) {
    const h = have.get(path);
    if (h === undefined) add(path, "deleted");
    else if (h.kind === "o") add(path, "special");
    else if (h.kind !== w.kind) add(path, "kind");
    else if (h.blob !== w.blob) add(path, "modified");
    else if (h.kind === "f" && h.exec !== w.exec) add(path, "mode");
  }
  for (const [path, h] of have) {
    if (want.has(path)) continue;
    if (h.kind !== "o" && prefixes.some((p) => path.startsWith(p) && plainSegments(path))) continue;
    add(path, h.kind === "o" ? "special" : "added");
  }
  return out;
}

/** No empty, `.` or `..` segment: the walker never emits one, so one that arrives is not an output file. */
const plainSegments = (path: string): boolean => path.split("/").every((s) => s !== "" && s !== "." && s !== "..");

/** A name shown to a person: one line, printable ASCII, the rest as \xNN (L67). */
function show(latin1Path: string): string {
  return latin1Path.slice(0, 120).replace(/[^\x20-\x7e]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

