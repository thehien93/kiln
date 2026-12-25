import { GitError, assertBaseBranch, assertSha, hasCommit, resolveCommit, runGit } from "../git/index.ts";
import { readBaseCursor, setBaseCursor } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import { sanitize } from "../context/fence.ts";
import type { NoticeInput } from "./notify.ts";
import type { BaseCommit, RevertSource } from "./types.ts";

/** The command that ends a cursor which cannot move (named in every notice about it, L: AD). */
export const RESET_CURSOR_COMMAND = "kiln reverts reset-cursor --project <id>";

export const MAX_COMMITS_PER_READ = 2000;
/** The cap of one message. The duty cuts at 262144 characters as well, so what lies beyond is not read by anyone. */
export const MAX_MESSAGE_BYTES = 262_144;
export const MAX_READ_BYTES = 16 * 1024 * 1024;
const OBJECT_SLACK = 8192;
const MAX_LIST_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

export interface GitRevertSourceOptions {
  store: Store;
  project: string;
  /** The repository that holds the base branch (the mirror, or `engine.git`). Opened by `engine/src/git`, never trusted. */
  gitDir: string;
  baseBranch: string;
  /** Tells a person. Called before the read goes on, so a crash after it repeats the call, which only counts. */
  notify: (n: NoticeInput) => void;
  /** Brings the base branch of `gitDir` up to date (fetch and publish). A throw is a failed read: the cursor stays. */
  refresh?: () => Promise<void>;
  maxCommits?: number;
  maxReadBytes?: number;
}

const run = (gitDir: string, args: readonly string[], more: { input?: string; maxOutputBytes?: number; okExitCodes?: readonly number[] } = {}) =>
  runGit(args, { gitDir, timeoutMs: GIT_TIMEOUT_MS, ...more });

async function isAncestor(gitDir: string, ancestor: string, of: string): Promise<boolean> {
  const r = await run(gitDir, ["merge-base", "--is-ancestor", assertSha(ancestor), assertSha(of)], { okExitCodes: [1] });
  return r.exitCode === 0;
}

/** Sizes of the objects, in the order of `shas`. A missing object is an error, never a size. */
async function sizesOf(gitDir: string, shas: readonly string[]): Promise<number[]> {
  const r = await run(gitDir, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: shas.map((s) => `${s}\n`).join(""), maxOutputBytes: 64 * shas.length + 1024 });
  const lines = r.stdout.toString("utf8").split("\n").filter((l) => l !== "");
  return shas.map((sha, i) => {
    const m = /^([0-9a-f]{40}) commit (\d+)$/.exec(lines[i] ?? "");
    if (m === null || m[1] !== sha) throw new GitError("GIT_FAILED", "git cat-file did not describe a commit for a listed sha");
    return Number(m[2]);
  });
}

/** The messages of `shas` (all within the byte bound the caller checked), parsed from the raw commit objects by their sizes. */
async function messagesOf(gitDir: string, shas: readonly string[], total: number): Promise<string[]> {
  const r = await run(gitDir, ["cat-file", "--batch"], { input: shas.map((s) => `${s}\n`).join(""), maxOutputBytes: total + 128 * shas.length + 1024 });
  const buf = r.stdout;
  const out: string[] = [];
  let pos = 0;
  for (const sha of shas) {
    const nl = buf.indexOf(0x0a, pos);
    const head = nl < 0 ? null : /^([0-9a-f]{40}) commit (\d+)$/.exec(buf.subarray(pos, nl).toString("utf8"));
    if (head === null || head[1] !== sha) throw new GitError("GIT_FAILED", "git cat-file --batch gave an answer that does not match the request");
    const size = Number(head[2]);
    const body = buf.subarray(nl + 1, nl + 1 + size);
    pos = nl + 1 + size + 1;
    const split = body.indexOf("\n\n");
    out.push(sanitize(split < 0 ? "" : body.subarray(split + 2).toString("utf8")));
  }
  return out;
}

interface Window { shas: string[]; messages: string[]; cut: boolean }

/** Up to `maxCommits` of `shas` that also fit `maxBytes`, oldest first; a commit over the per-message cap is listed with no message and reported. */
async function windowOf(o: GitRevertSourceOptions, shas: readonly string[], maxBytes: number): Promise<Window & { tooLarge: string[] }> {
  const sizes = await sizesOf(o.gitDir, shas);
  const keep: string[] = [];
  const tooLarge: string[] = [];
  let total = 0;
  for (const [i, sha] of shas.entries()) {
    const big = sizes[i]! > MAX_MESSAGE_BYTES + OBJECT_SLACK;
    const need = big ? 0 : sizes[i]!;
    if (total + need > maxBytes && keep.length > 0) return finish(true);
    total += need;
    keep.push(sha);
    if (big) tooLarge.push(sha);
  }
  return finish(false);
  async function finish(cut: boolean): Promise<Window & { tooLarge: string[] }> {
    const readable = keep.filter((s) => !tooLarge.includes(s));
    const read = readable.length === 0 ? [] : await messagesOf(o.gitDir, readable, total);
    const byId = new Map(readable.map((s, i) => [s, read[i]!]));
    return { shas: keep, messages: keep.map((s) => byId.get(s) ?? ""), cut, tooLarge };
  }
}

/**
 * Production `RevertSource` over the base branch of one repository (#168; spec 4.1 and 4.2).
 *  - The position is a sha in SQLite, one per project, moved only by `advance`, by compare-and-set on the value that was read.
 *  - The first read has no position: it reads nothing and `advance` sets the position to the tip. Reverts that landed before
 *    that first read are not seen (the window is named in the PR); merges the engine recorded start after it.
 *  - Each read pins the tip it resolved: the listing, the cursor it offers and `contains` all use that sha, never the branch name.
 *  - A cursor that is no ancestor of the tip (the base was force-pushed) reads `cursor..tip`, which lists every commit
 *    the cursor does not reach; a person is told. A cursor that is not a commit here at all reads the whole history if it fits.
 *    When it does not fit, the read is cut and the notice names the command that ends the state.
 *  - A read is cut by commit count and by bytes; `complete` is false then and the tick leaves the cursor.
 */
export function gitRevertSource(o: GitRevertSourceOptions): RevertSource {
  const base = assertBaseBranch(o.baseBranch);
  const ref = `refs/heads/${base}`;
  const maxCommits = o.maxCommits ?? MAX_COMMITS_PER_READ;
  const maxBytes = o.maxReadBytes ?? MAX_READ_BYTES;
  let pinned: string | undefined;

  async function listRange(range: string, key: string, text: string): Promise<string[]> {
    try {
      const r = await run(o.gitDir, ["rev-list", "--reverse", "--topo-order", range, "--"], { maxOutputBytes: MAX_LIST_BYTES });
      return r.stdout.toString("utf8").split("\n").filter((l) => l !== "").map((l) => assertSha(l));
    } catch (e) {
      if (e instanceof GitError && e.code === "OUTPUT_LIMIT") {
        o.notify({ kind: "base-read-cut", key, text });
      }
      throw e;
    }
  }

  return {
    async read() {
      if (o.refresh !== undefined) await o.refresh();
      const tip = await resolveCommit(o.gitDir, ref);
      pinned = tip;
      const cursor = readBaseCursor(o.store, o.project);
      if (cursor === undefined) {
        o.notify({ kind: "base-baseline", key: `base-baseline:${tip}`, text: `Kiln watches the base branch ${base} for reverts from commit ${tip} on. A revert that landed before this first read is not seen.` });
      }
      if (cursor === undefined) return { commits: [], complete: true, advance: () => { setBaseCursor(o.store, o.project, null, tip); } };
      if (cursor === tip) return { commits: [], complete: true, advance: () => {} };
      const known = await hasCommit(o.gitDir, cursor);
      let range = tip;
      if (known && !(await isAncestor(o.gitDir, cursor, tip))) {
        o.notify({ kind: "base-rewritten", key: `base-rewritten:${cursor}`, text: `The base branch ${base} no longer contains the commit ${cursor} that was read last (it was force-pushed or rewritten). Kiln reads every commit the old position does not reach, so no revert is skipped. Merges that were recorded on the old history need a look.` });
      }
      if (known) range = `${cursor}..${tip}`;
      else o.notify({ kind: "base-cursor-lost", key: `base-cursor-lost:${cursor}`, text: `The commit ${cursor} where the base branch was read last is not in the repository. Kiln reads the whole history of ${base} while it fits ${maxCommits} commits. If it does not, run: ${RESET_CURSOR_COMMAND} (it skips what lies between).` });
      const listed = await listRange(range, `base-read-cut:${cursor}`, `The history of ${base} since the last read is too long to list. Run: ${RESET_CURSOR_COMMAND}`);
      const w = await windowOf(o, listed.slice(0, maxCommits), maxBytes);
      for (const sha of w.tooLarge) o.notify({ kind: "base-commit-too-large", key: `base-commit-too-large:${sha}`, text: `The commit ${sha} on ${base} has a message over ${MAX_MESSAGE_BYTES} bytes. Kiln did not read it: a revert named inside it is not seen.` });
      const complete = !w.cut && listed.length <= maxCommits;
      if (!complete) o.notify({ kind: "base-read-cut", key: `base-read-cut:${cursor}`, text: `More than ${maxCommits} commits (or ${maxBytes} bytes of messages) of ${base} came after the last read. The cursor stays until a person runs: ${RESET_CURSOR_COMMAND}` });
      const commits: BaseCommit[] = w.shas.map((sha, i) => ({ sha, message: w.messages[i]! }));
      const last = w.shas.at(-1);
      // A complete read ends at the tip even when it listed nothing (the base went back to a commit the cursor already passed).
      const to = complete ? tip : last;
      return { commits, complete, advance: () => { if (to !== undefined) setBaseCursor(o.store, o.project, cursor, to); } };
    },
    async contains(sha) {
      assertSha(sha);
      if (pinned === undefined) throw new GitError("INVALID_ARGUMENT", "contains asked before a read pinned the tip of the base branch");
      if (!(await hasCommit(o.gitDir, sha))) return false;
      return await isAncestor(o.gitDir, sha, pinned);
    },
  };
}

export type SkipReport = { from: string | null; to: string; commits: number; reverts: number };

/** What `kiln reverts reset-cursor` would skip: the commits between the cursor and the tip, and how many look like reverts. Reads only. */
export async function describeSkip(store: Store, project: string, gitDir: string, baseBranch: string): Promise<SkipReport> {
  const to = await resolveCommit(gitDir, `refs/heads/${assertBaseBranch(baseBranch)}`);
  const from = readBaseCursor(store, project) ?? null;
  const range = from !== null && (await hasCommit(gitDir, from)) ? `${from}..${to}` : to;
  const count = async (extra: readonly string[]): Promise<number> =>
    Number((await run(gitDir, ["rev-list", "--count", ...extra, range, "--"], { maxOutputBytes: 64 })).stdout.toString().trim());
  return { from, to, commits: await count([]), reverts: await count(["--grep=This reverts commit", "--grep=^Reverts "]) };
}
