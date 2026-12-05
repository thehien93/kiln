// Reads one file of the evidence volume for the engine (spec 7.4, I7). Usage: node kiln-read-evidence.mjs <dir> <name> <max bytes>
// Prints the bytes of a regular file of at most <max> bytes. Exit codes tell why not:
//   10 missing   11 not a regular file (symlink, directory, FIFO, device, socket)   12 larger than <max>   13 read error
// The open never follows a symlink and never blocks on a FIFO.
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";

const [dir, name, maxText] = process.argv.slice(2);
const max = Number(maxText);
if (!dir || !name || name.includes("/") || !Number.isInteger(max) || max < 1) {
  process.stderr.write("usage: kiln-read-evidence.mjs <dir> <name> <max>\n");
  process.exit(2);
}
let fd;
try {
  fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
} catch (error) {
  const notRegular = error.code === "ELOOP" || error.code === "EISDIR" || error.code === "ENXIO";
  process.exit(error.code === "ENOENT" ? 10 : notRegular ? 11 : 13);
}
try {
  const stat = fstatSync(fd);
  if (!stat.isFile()) process.exit(11);
  if (stat.size > max) process.exit(12);
  const chunks = [];
  let total = 0;
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    const n = readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > max) process.exit(12);
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  let out = Buffer.concat(chunks);
  while (out.length > 0) out = out.subarray(writeSync(1, out));
} catch {
  process.exit(13);
} finally {
  closeSync(fd);
}
