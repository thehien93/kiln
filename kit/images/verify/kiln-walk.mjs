// Directory reads for the helpers of this image (spec 7.4). A directory of the head can hold any number of entries,
// so a helper never reads one whole (readdirSync would allocate every name before the caller could count): it reads
// entry by entry and stops as soon as its budget is spent. Names are Buffers: a name that is not UTF-8 keeps its bytes.
import { opendirSync } from "node:fs";

export class TooManyEntries extends Error {}

/** The names of `path`, unsorted, at most `limit` of them; throws TooManyEntries at the first one over, having read limit+1 entries. */
export function listNames(path, limit) {
  const dir = opendirSync(path, { encoding: "buffer" });
  const names = [];
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (names.length >= limit) throw new TooManyEntries(`more than ${limit} entries`);
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
  return names;
}

/** Up to `count` names of `path` (the first ones the directory yields). For emptying a directory in bounded memory. */
export function firstNames(path, count) {
  const dir = opendirSync(path, { encoding: "buffer" });
  const names = [];
  try {
    for (let entry = dir.readSync(); entry !== null && names.length < count; entry = dir.readSync()) names.push(entry.name);
  } finally {
    dir.closeSync();
  }
  return names;
}
