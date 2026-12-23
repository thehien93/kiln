import { runGit } from "../git/index.ts";
import { ExportRejectedError } from "./errors.ts";

/** A symlink target longer than this is refused (PATH_MAX on Linux is 4096). */
export const MAX_LINK_TARGET_BYTES = 4096;
/** More symlinks than this in one commit are refused: their targets are read in one go and held. */
export const MAX_LINKS = 20_000;
const STRICT = new TextDecoder("utf-8", { fatal: true });

function decode(oid: string, bytes: Buffer): string {
  const what = `a symlink target (blob ${oid.slice(0, 12)})`;
  if (bytes.length === 0) throw new ExportRejectedError(`${what} is empty`);
  if (bytes.includes(0)) throw new ExportRejectedError(`${what} holds a NUL byte`);
  try {
    return STRICT.decode(bytes);
  } catch {
    throw new ExportRejectedError(`${what} is not valid UTF-8`);
  }
}

/**
 * The targets of symlinks, by blob id, in two git calls whatever their number (not one process per link): the sizes first, so a blob that is
 * over MAX_LINK_TARGET_BYTES is never read, then the content. A target that is empty, holds a NUL byte, is not UTF-8 or is too long is a
 * verdict on the head (ExportRejectedError), not a fault of ours: the helper that lists the checkout reports the bytes, and bytes
 * that the engine decoded lossily could not be compared with them.
 */
export async function readLinkTargets(gitDir: string, oids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(oids)];
  const out = new Map<string, string>();
  if (unique.length === 0) return out;
  const input = `${unique.join("\n")}\n`;
  const sizes = (await runGit(["cat-file", "--batch-check"], { gitDir, input, maxOutputBytes: unique.length * 100 + 1024 })).stdout.toString("latin1").split("\n");
  if (sizes.pop() !== "" || sizes.length !== unique.length) throw new Error("git cat-file --batch-check: unexpected output");
  for (const [i, line] of sizes.entries()) {
    const m = /^([0-9a-f]{40}) blob (\d+)$/.exec(line);
    const oid = unique[i]!;
    if (m === null || m[1] !== oid) throw new Error(`git cat-file --batch-check: unexpected line ${JSON.stringify(line.slice(0, 80))}`);
    if (Number(m[2]) > MAX_LINK_TARGET_BYTES) throw new ExportRejectedError(`a symlink target (blob ${oid.slice(0, 12)}) is ${m[2]} bytes, more than ${MAX_LINK_TARGET_BYTES}`);
  }
  const body = (await runGit(["cat-file", "--batch"], { gitDir, input, maxOutputBytes: unique.length * (MAX_LINK_TARGET_BYTES + 100) + 1024 })).stdout;
  let at = 0;
  for (const oid of unique) {
    const nl = body.indexOf(10, at);
    const m = nl < 0 ? null : /^([0-9a-f]{40}) blob (\d+)$/.exec(body.subarray(at, nl).toString("latin1"));
    if (m === null || m[1] !== oid) throw new Error("git cat-file --batch: unexpected output");
    const size = Number(m[2]);
    out.set(oid, decode(oid, body.subarray(nl + 1, nl + 1 + size)));
    at = nl + 1 + size + 1;
  }
  return out;
}
