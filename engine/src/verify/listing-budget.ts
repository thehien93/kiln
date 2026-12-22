/**
 * The one number that the integrity listing and the export share (L124). The integrity helper prints one line per entry of the
 * checkout, with every path as base64, and stops at `LISTING_MAX_BYTES`; that stop is reached only after the install has been paid for.
 * Names are what the head controls and what the listing grows with, so the export refuses a tree whose estimated listing is over
 * `EXPORT_LISTING_BUDGET`, before any container exists.
 *
 * Why three quarters: the other quarter (16 MiB, room for about 100,000 more entries of an average name) is for what the install makes
 * outside the dependency paths, which nothing can know before it runs. Over the budget at the integrity check stays a verdict
 * (`failed`, stage integrity), never infrastructure.
 *
 * The 10 minute and the memory limit of the lister cannot be reached by a tree inside the export caps on a healthy machine. Entries are
 * at most 200,000 (export) and their names add up to at most this budget (48 MiB of listing, so about 9,700 entries of 3,900-byte names,
 * or 200,000 entries of an average name). The lister costs one readdir entry and one lstat per entry, and holds the names of one directory
 * and 512 lines, so its time and its memory grow with the listing and the entry count, both of which are capped. Measured in the verify
 * image on Linux (docker, 2 shapes at the budget, output to /dev/null): a wide tree of 9,695 files with 3,860-byte paths took 0.3 s, and a
 * deep tree (1,990 nested directories, 9,357 files with 4,000-byte paths, the worst case for the path walk of lstat) took 1.9 s, both inside
 * a 96 MiB memory limit, against the 600 s timeout and the 4 GiB default limit of a helper container. That is a factor of 300 for time
 * and of 40 for memory. What the install makes is the only thing left that nothing can know before it runs; it stays a verdict.
 */
export const LISTING_MAX_BYTES = 64 * 1024 * 1024;
export const EXPORT_LISTING_BUDGET = (LISTING_MAX_BYTES / 4) * 3;

/** `E <b64 path> <type> <mode> <nlink> <size>\n`: everything but the path, at its longest (mode 5 digits, nlink and size 15 digits each). */
const E_LINE_OVERHEAD = 2 + 1 + 1 + 1 + 5 + 1 + 15 + 1 + 15 + 1;
/** `T <b64 path> <b64 target>\n` without the two names. */
const T_LINE_OVERHEAD = 2 + 1 + 1;

const base64Length = (bytes: number): number => 4 * Math.ceil(bytes / 3);

/** The most that the integrity helper prints for one entry: its E line, and for a symlink its T line too. */
export function listingBytes(pathBytes: number, linkTargetBytes?: number): number {
  const e = E_LINE_OVERHEAD + base64Length(pathBytes);
  return linkTargetBytes === undefined ? e : e + T_LINE_OVERHEAD + base64Length(pathBytes) + base64Length(linkTargetBytes);
}
