// Replaces every symlink of a checkout by a regular file that holds the link's target text (spec 7.4 rule 6, B4 of the
// review of #108). This is what `git checkout` writes with core.symlinks=false, and the file has the same blob id as the
// link, so the engine can still compare the tree with `git ls-tree`. After this the evaluator's tools cannot be pointed
// out of the checkout through a link of the PR: there is no link to follow. Never follows a link (lstat only).
// Usage: node kiln-defang-links.mjs <checkout>. The top-level `.git` is left alone. Prints the number of links replaced.
import { lstatSync, readdirSync, readlinkSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
if (!root) {
  process.stderr.write("usage: kiln-defang-links.mjs <checkout>\n");
  process.exit(2);
}
let replaced = 0;
let seen = 0;
const MAX = Number(process.env.KILN_WALK_MAX_ENTRIES ?? 200000);
function walk(dir, top) {
  for (const name of readdirSync(dir)) {
    if (top && name === ".git") continue;
    if (++seen > MAX) {
      process.stderr.write("kiln-defang-links: too many entries\n");
      process.exit(3);
    }
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(path, { encoding: "buffer" });
      const tmp = `${path}.kiln-defang`;
      writeFileSync(tmp, target, { mode: 0o644, flag: "wx" });
      unlinkSync(path);
      renameSync(tmp, path);
      replaced += 1;
    } else if (st.isDirectory()) walk(path, false);
  }
}
walk(root, true);
process.stdout.write(`${replaced}\n`);
