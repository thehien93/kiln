// Lists what is on disk under a checkout, without git and without following links (spec 7.4 rule 6 and L88).
// Run by the engine in a helper container with the checkout mounted read-only, after every process of the
// evaluator was killed. Output: one record per non-directory entry, `<kind> <x> <blob id> <path>\0`:
//   kind f = file, l = symlink, o = anything else (fifo, socket, device). x = 1 when an execute bit is set.
// The blob id is what `git hash-object` would give (a symlink hashes its target text). The top-level `.git`
// is skipped; a `.git` anywhere else is listed like any other entry. Limits are enforced while walking.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { EXIT_OVER_LIMIT, MAX_BYTES, MAX_ENTRIES } from "./kiln-limits.mjs";

const root = process.argv[2];
let entries = 0;
let bytes = 0;
// Exit 3 is only "over a limit" (the head was already that big, or the evaluator wrote that much): the engine treats it as
// policy. Every other failure of the walk exits 5 and stays "could not be checked".
const fail = (why, code = 5) => {
  process.stderr.write(`kiln-tree-walk: ${why}\n`);
  process.exit(code);
};
const blobId = (head, chunks) => {
  const h = createHash("sha1").update(head);
  for (const c of chunks) h.update(c);
  return h.digest("hex");
};
function hashFile(path, size) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return null;
    const h = createHash("sha1").update(`blob ${size}\0`);
    const buf = Buffer.allocUnsafe(1 << 20);
    let left = size;
    while (left > 0) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, left), null);
      if (n === 0) fail(`file changed while it was read: ${path.toString("latin1").slice(0, 100)}`);
      h.update(buf.subarray(0, n));
      left -= n;
    }
    return h.digest("hex");
  } finally {
    closeSync(fd);
  }
}
function walk(dir, rel) {
  for (const name of readdirSync(dir, { encoding: "buffer" })) {
    if (rel.length === 0 && name.equals(Buffer.from(".git"))) continue;
    if (++entries > MAX_ENTRIES) fail(`more than ${MAX_ENTRIES} entries`, EXIT_OVER_LIMIT);
    const path = Buffer.concat([dir, Buffer.from("/"), name]);
    const relPath = rel.length === 0 ? name : Buffer.concat([rel, Buffer.from("/"), name]);
    const st = lstatSync(path);
    if (st.isDirectory()) {
      walk(path, relPath);
      continue;
    }
    let kind = "o";
    let id = "-";
    if (st.isSymbolicLink()) {
      const target = Buffer.from(readlinkSync(path, { encoding: "buffer" }));
      kind = "l";
      id = blobId(`blob ${target.length}\0`, [target]);
    } else if (st.isFile()) {
      bytes += st.size;
      if (bytes > MAX_BYTES) fail(`more than ${MAX_BYTES} bytes of files`, EXIT_OVER_LIMIT);
      kind = "f";
      id = hashFile(path, st.size) ?? "-";
      if (id === "-") kind = "o";
    }
    const x = kind === "f" && (st.mode & 0o111) !== 0 ? 1 : 0;
    process.stdout.write(Buffer.concat([Buffer.from(`${kind} ${x} ${id} `), relPath, Buffer.from([0])]));
  }
}
if (root === undefined) fail("usage: kiln-tree-walk.mjs <dir>");
walk(Buffer.from(root), Buffer.alloc(0));
