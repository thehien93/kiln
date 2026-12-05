import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Dossier } from "./dossier.ts";
import { TEMP_SUFFIX } from "./names.ts";
import { assertRealDirectory } from "./safe-fs.ts";

/**
 * Remove temp files left by a write that was killed. Only regular files named `.<x>.kiln-tmp` and older than
 * `olderThanMs` (default 60 s, so a write in flight in another process is left alone) are removed; links
 * and directories are never touched. Returns the relative paths removed.
 */
export function sweepTempFiles(d: Dossier, olderThanMs = 60_000, now = Date.now()): string[] {
  assertRealDirectory(d.root);
  const removed: string[] = [];
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const st = lstatSync(full);
      if (st.isDirectory()) visit(full, rel);
      else if (st.isFile() && name.startsWith(".") && name.endsWith(TEMP_SUFFIX) && now - st.mtimeMs >= olderThanMs) {
        unlinkSync(full);
        removed.push(rel);
      }
    }
  };
  visit(d.root, "");
  return removed.sort();
}
