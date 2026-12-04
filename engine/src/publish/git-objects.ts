import { GitError, assertSha, runGit } from "../git/index.ts";
import { PublishError } from "./errors.ts";

export interface ReadObjectsOptions {
  gitDir: string;
  /** Largest single object, in bytes. */
  maxEach: number;
  /** Largest sum of all objects read. */
  maxTotal: number;
  /** Names an object in an error, without its content: `path in commit`, `commit abc`. */
  describe: (id: string) => string;
}

function tooBig(what: string, limit: number, id: string, opts: ReadObjectsOptions): PublishError {
  return new PublishError("UNSCANNABLE", `push blocked: content cannot be scanned: ${what} over ${limit} bytes (${opts.describe(id)})`, {
    details: { reason: what, id },
  });
}

/**
 * Read objects by id with a size check before any content is read: one
 * `cat-file --batch-check` for the sizes, one `--batch` for the bytes. An
 * object over `maxEach`, or a total over `maxTotal`, is UNSCANNABLE.
 */
export async function readObjects(ids: readonly string[], opts: ReadObjectsOptions): Promise<Map<string, Buffer>> {
  const unique = [...new Set(ids)];
  for (const id of unique) assertSha(id, "object id");
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const input = `${unique.join("\n")}\n`;

  const check = await runGit(["cat-file", "--batch-check"], { gitDir: opts.gitDir, input, maxOutputBytes: 1024 * 1024 + unique.length * 100 });
  let total = 0;
  for (const line of check.stdout.toString("utf8").split("\n")) {
    if (line === "") continue;
    const [id, type, size] = line.split(" ");
    if (type === undefined || size === undefined) {
      throw new PublishError("UNSCANNABLE", "push blocked: an object to scan is missing from engine.git", { details: { id } });
    }
    const n = Number(size);
    if (n > opts.maxEach) throw tooBig("object", opts.maxEach, id!, opts);
    total += n;
    if (total > opts.maxTotal) throw tooBig("total content", opts.maxTotal, id!, opts);
  }

  let batch: Buffer;
  try {
    batch = (await runGit(["cat-file", "--batch"], { gitDir: opts.gitDir, input, maxOutputBytes: total + unique.length * 100 + 4096 })).stdout;
  } catch (e) {
    if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw tooBig("total content", opts.maxTotal, unique[0]!, opts);
    throw e;
  }
  let pos = 0;
  while (pos < batch.length) {
    const nl = batch.indexOf(0x0a, pos);
    const [id, , size] = batch.subarray(pos, nl).toString("utf8").split(" ");
    const n = Number(size);
    if (nl === -1 || id === undefined || !Number.isInteger(n)) {
      throw new PublishError("UNSCANNABLE", "push blocked: git answered with an unreadable object stream");
    }
    out.set(id, batch.subarray(nl + 1, nl + 1 + n));
    pos = nl + 1 + n + 1;
  }
  return out;
}
