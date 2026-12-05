import { assertSha, runGit } from "../git/index.ts";
import { PINNED_DIFF_FLAGS, PINNED_GLOBAL } from "./diff-pins.ts";

export interface RawChange {
  path: string;
  oldMode: string;
  newMode: string;
  /** Blob before; null when the file did not exist at `from`. */
  oldBlob: string | null;
  /** Blob after; null when the file is gone at `to`. */
  newBlob: string | null;
}

const ZERO = /^0+$/;
const GITLINK = "160000";

/**
 * Net changes between two commits with blob ids: what the push leaves at its
 * head, as opposed to what each commit added on the way. Gitlinks are left out
 * (they hold a commit id, not content). Same pins as every other guard diff.
 */
export async function rawChanges(gitDir: string, from: string, to: string): Promise<RawChange[]> {
  assertSha(from, "from sha");
  assertSha(to, "to sha");
  const r = await runGit(
    [...PINNED_GLOBAL, "diff-tree", "-r", "-z", "--raw", "--full-index", ...PINNED_DIFF_FLAGS, from, to, "--"],
    { gitDir, maxOutputBytes: 64 * 1024 * 1024 },
  );
  const tokens = r.stdout.toString("utf8").split("\0");
  const out: RawChange[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = /^:(\d+) (\d+) ([0-9a-f]{40}) ([0-9a-f]{40}) [A-Z]\d*$/.exec(tokens[i]!);
    const path = tokens[i + 1]!;
    if (!meta || path === "") continue;
    if (meta[1] === GITLINK || meta[2] === GITLINK) continue;
    out.push({
      path,
      oldMode: meta[1]!,
      newMode: meta[2]!,
      oldBlob: ZERO.test(meta[3]!) ? null : meta[3]!,
      newBlob: ZERO.test(meta[4]!) ? null : meta[4]!,
    });
  }
  return out;
}
