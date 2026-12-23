// Replaces every symlink of a checkout by a regular file that holds the link's target text (spec 7.4 rule 6, B4 of the
// review of #108). This is what `git checkout` writes with core.symlinks=false, and the file has the same blob id as the
// link, so the engine can still compare the tree with `git ls-tree`. After this the evaluator's tools cannot be pointed
// out of the checkout through a link of the PR: there is no link to follow. Never follows a link (lstat only).
// Names are bytes, not text: every path is a Buffer (a name that is not valid UTF-8 is a legal name in git), and no
// temporary name is made inside the checkout (it could collide with a name of the head): the link is removed and the file
// is created with `wx` in its place. Nothing else runs in the checkout at this point.
// Usage: node kiln-defang-links.mjs <checkout>. The top-level `.git` is left alone. Prints the number of links replaced.
// Exit codes: 0 ok, 2 usage, 3 over a limit of kiln-limits.mjs (entries or bytes of files, reason on stderr), other = a failure of
// the machine. The engine treats 3 as a verdict about the head (BLOCKED), never as a reason to retry. There is no other failure
// that comes from the head: a link target is bytes of at most PATH_MAX and is written as a file of that size.
import { EXIT_OVER_LIMIT, MAX_BYTES, MAX_ENTRIES } from "./kiln-limits.mjs";
import { lstatSync, readdirSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";

const rootArg = process.argv[2];
if (!rootArg) {
  process.stderr.write("usage: kiln-defang-links.mjs <checkout>\n");
  process.exit(2);
}
const root = Buffer.from(rootArg);
const DOT_GIT = Buffer.from(".git");
const SLASH = Buffer.from("/");
let replaced = 0;
let seen = 0;
let bytes = 0;

function refuse(code, why) {
  process.stderr.write(`kiln-defang-links: ${why}\n`);
  process.exit(code);
}

function replace(path) {
  const target = readlinkSync(path, { encoding: "buffer" });
  // The link becomes a file, and the post-run walk counts that file: count it now, so that both count the same bytes.
  bytes += target.length;
  if (bytes > MAX_BYTES) refuse(EXIT_OVER_LIMIT, `more than ${MAX_BYTES} bytes of files`);
  unlinkSync(path);
  writeFileSync(path, target, { mode: 0o644, flag: "wx" });
  replaced += 1;
}

function walk(dir, top) {
  for (const name of readdirSync(dir, { encoding: "buffer" })) {
    if (top && name.equals(DOT_GIT)) continue;
    if (++seen > MAX_ENTRIES) refuse(EXIT_OVER_LIMIT, `more than ${MAX_ENTRIES} entries`);
    const path = Buffer.concat([dir, SLASH, name]);
    const st = lstatSync(path);
    if (st.isFile()) {
      // The same count as the post-run walk: a head the walk would refuse is refused here, before the paid run.
      bytes += st.size;
      if (bytes > MAX_BYTES) refuse(EXIT_OVER_LIMIT, `more than ${MAX_BYTES} bytes of files`);
    } else if (st.isSymbolicLink()) {
      replace(path);
    } else if (st.isDirectory()) walk(path, false);
  }
}
walk(root, true);
process.stdout.write(`${replaced}\n`);
