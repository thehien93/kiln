// Writes verify.json and proves it is what was meant: write to a temp file, rename, read back and compare
// the exact bytes. A background process that overwrites the file after the rename, a full disk that
// truncated it, or a file replaced by something else make this throw, and the caller then exits non-zero.
// `io` is injectable so a test can simulate those cases; it defaults to node:fs.

import * as nodeFs from "node:fs";
import { join } from "node:path";

export function writeVerified(dir, result, io = nodeFs) {
  const text = `${JSON.stringify(result, null, 2)}\n`;
  const tmp = join(dir, `verify.json.tmp-${process.pid}`);
  const target = join(dir, "verify.json");
  io.writeFileSync(tmp, text);
  io.renameSync(tmp, target);
  const back = io.readFileSync(target, "utf8");
  if (back !== text) throw new Error("verify.json read back differently from what was written");
}
