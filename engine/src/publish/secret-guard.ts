import { createHash } from "node:crypto";
import { GitError, assertAbsoluteDir, assertSha, runGit } from "../git/index.ts";
import { layoutAdded, parseAddedFiles, type AddedFile } from "./diff-parse.ts";
import { PINNED_DIFF_FLAGS, PINNED_GLOBAL } from "./diff-pins.ts";
import { PublishError, safePath } from "./errors.ts";
import { readObjects } from "./git-objects.ts";
import { commitsInRange, diffOrigin } from "./range.ts";
import { rawChanges, type RawChange } from "./raw-diff.ts";
import { DEFAULT_SCAN_LIMITS, ScanSession, type ScannerRef, type ScanLimits } from "./scan-pool.ts";

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const MAX_REPORTED = 20;
const BINARY_SNIFF_BYTES = 8000;

export type FindingKind = "added" | "final" | "name" | "message";

export interface SecretScanOptions {
  gitDir: string;
  base: string;
  head: string;
  /** Commits the remote already has are skipped; pass the remote head when it exists locally. */
  alreadyPushed?: readonly string[];
  scanner: ScannerRef;
  /** Largest single file or object handed to the scanner. Default 5 MiB. */
  maxFileBytes?: number;
  limits?: Partial<ScanLimits>;
  /** The task lock's signal: aborting it stops the scanner thread. */
  signal?: AbortSignal;
}

export interface SafeFinding {
  commit: string | null;
  path: string;
  rule: string;
  line: number | null;
  kind: FindingKind;
}

interface Hit extends SafeFinding {
  /** rule plus the scanner's fingerprint, when it gives one: how "already in base" is matched. */
  key: string;
}

const looksBinary = (b: Buffer): boolean => b.subarray(0, BINARY_SNIFF_BYTES).includes(0);

/** Copy only a rule name, a line number and a hex fingerprint out of an untrusted finding. */
function toHit(raw: unknown, ctx: Omit<SafeFinding, "rule" | "line">): Hit {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const rule = typeof o["rule"] === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(o["rule"]) ? o["rule"] : "unknown";
  const line = typeof o["line"] === "number" && Number.isInteger(o["line"]) && o["line"] > 0 ? o["line"] : null;
  const fp = typeof o["fingerprint"] === "string" && /^[0-9a-f]{8,64}$/.test(o["fingerprint"]) ? o["fingerprint"] : "";
  return { ...ctx, rule, line, key: `${rule}|${fp}` };
}

function unscannable(reason: string, f?: { path: string; commit: string | null }): PublishError {
  const where = f ? ` (${safePath(f.path)}${f.commit ? ` in ${f.commit.slice(0, 12)}` : ""})` : "";
  return new PublishError("UNSCANNABLE", `push blocked: content cannot be scanned: ${reason}${where}`, {
    details: { reason, ...(f ? { path: safePath(f.path), commit: f.commit } : {}) },
  });
}

async function addedDiff(gitDir: string, commits: readonly string[]): Promise<string> {
  try {
    const r = await runGit(
      [...PINNED_GLOBAL, "diff-tree", "--stdin", "-r", "-m", "--root", "-p", "--unified=0", "--full-index", ...PINNED_DIFF_FLAGS],
      { gitDir, input: `${commits.join("\n")}\n`, maxOutputBytes: MAX_DIFF_BYTES },
    );
    return r.stdout.toString("utf8");
  } catch (e) {
    if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw unscannable(`diff over ${MAX_DIFF_BYTES} bytes`);
    throw e;
  }
}

/** Hits of `id`'s findings minus the ones the same file already had in base (multiset difference). */
function newOnly(now: Hit[], before: Hit[]): Hit[] {
  const left = new Map<string, number>();
  for (const h of before) left.set(h.key, (left.get(h.key) ?? 0) + 1);
  return now.filter((h) => {
    const n = left.get(h.key) ?? 0;
    if (n === 0) return true;
    left.set(h.key, n - 1);
    return false;
  });
}

function chunkLines(lines: readonly string[], maxBytes: number): string[] {
  const chunks: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const l of lines) {
    const n = Buffer.byteLength(l) + 1;
    if (size + n > maxBytes && cur.length > 0) {
      chunks.push(cur.join("\n"));
      cur = [];
      size = 0;
    }
    cur.push(l);
    size += n;
  }
  if (cur.length > 0) chunks.push(cur.join("\n"));
  return chunks;
}

interface Ctx {
  session: ScanSession;
  gitDir: string;
  maxBytes: number;
  signal: AbortSignal | undefined;
}

async function scanHits(c: Ctx, text: string, scanPath: string, ctx: Omit<SafeFinding, "rule" | "line">): Promise<Hit[]> {
  if (c.signal?.aborted) throw new PublishError("ABORTED", "the task lock was lost; scan stopped");
  const raw = await c.session.scan(text, scanPath);
  return raw.map((r) => toHit(r, ctx));
}

/** What each commit added, at real line numbers. A changed binary file is scanned whole. */
async function scanAdded(c: Ctx, files: AddedFile[], blobs: Map<string, Buffer>): Promise<Hit[]> {
  const hits: Hit[] = [];
  // A merge commit reports its diff once per parent: scan the same added text once.
  const seen = new Set<string>();
  for (const f of files) {
    let text: string;
    if (f.binary) {
      if (f.newBlob === null) continue;
      text = blobs.get(f.newBlob)!.toString("latin1");
    } else {
      if (f.addedBytes > c.maxBytes) throw unscannable(`added text over ${c.maxBytes} bytes`, f);
      if (f.added.size === 0) continue;
      text = layoutAdded(f.added);
    }
    const id = `${f.commit}\0${f.path}\0${createHash("sha256").update(text).digest("hex")}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (text !== "") hits.push(...(await scanHits(c, text, f.path, { commit: f.commit, path: safePath(f.path), kind: "added" })));
  }
  return hits;
}

/** The text each touched file ends with, so a secret built over several commits is found; what base already had is not a finding. */
async function scanFinal(c: Ctx, changes: RawChange[], blobs: Map<string, Buffer>): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const ch of changes) {
    if (ch.newBlob === null) continue;
    const now = blobs.get(ch.newBlob)!;
    if (looksBinary(now)) continue; // scanned whole by scanAdded
    const ctx = { commit: null, path: safePath(ch.path), kind: "final" as const };
    let found = await scanHits(c, now.toString("utf8"), ch.path, ctx);
    if (found.length > 0 && ch.oldBlob !== null) {
      const old = blobs.get(ch.oldBlob)!;
      if (!looksBinary(old)) found = newOnly(found, await scanHits(c, old.toString("utf8"), ch.path, ctx));
    }
    hits.push(...found);
  }
  return hits;
}

async function scanNamesAndMessages(c: Ctx, paths: readonly string[], commits: readonly string[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const chunk of chunkLines([...new Set(paths)], c.maxBytes)) {
    hits.push(...(await scanHits(c, chunk, "(file names)", { commit: null, path: "(file names)", kind: "name" })));
  }
  const objects = await readObjects(commits, {
    gitDir: c.gitDir, maxEach: c.maxBytes, maxTotal: DEFAULT_SCAN_LIMITS.maxTotalBytes,
    describe: (id) => `commit ${id.slice(0, 12)}`,
  });
  for (const id of commits) {
    // The whole object: message, author and committer names and emails.
    const text = objects.get(id)!.toString("utf8");
    hits.push(...(await scanHits(c, text, "(commit message)", { commit: id, path: "(commit message)", kind: "message" })));
  }
  return hits;
}

/**
 * Scan what a push would put on the remote. Four views, all of the commits
 * the remote does not have: (1) the lines each commit added, so a secret added
 * in a WIP commit and removed later is found; (2) the final text of every file
 * the push changes, measured from the fork point, with what that file already
 * had in base not counted; (3) every file name; (4) every commit object.
 *
 * The scanner runs in a worker thread with time, memory, count and byte limits.
 * Anything that cannot be scanned (binary or text over `maxFileBytes`, a diff
 * over 64 MiB, a limit hit, a scanner that fails) blocks the push.
 */
export async function assertNoSecrets(opts: SecretScanOptions): Promise<void> {
  assertAbsoluteDir(opts.gitDir, "git dir");
  assertSha(opts.base, "base sha");
  assertSha(opts.head, "head sha");
  const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const limits: ScanLimits = { ...DEFAULT_SCAN_LIMITS, ...opts.limits };
  const commits = await commitsInRange(opts.gitDir, opts.base, opts.head, opts.alreadyPushed ?? []);
  if (commits.length === 0) return;

  const added = parseAddedFiles(await addedDiff(opts.gitDir, commits));
  const changes = await rawChanges(opts.gitDir, await diffOrigin(opts.gitDir, opts.base, opts.head), opts.head);
  const names = new Map<string, string>();
  for (const f of added) if (f.newBlob) names.set(f.newBlob, f.path);
  for (const ch of changes) for (const id of [ch.newBlob, ch.oldBlob]) if (id) names.set(id, ch.path);
  const blobIds = [
    ...added.filter((f) => f.binary && f.newBlob).map((f) => f.newBlob!),
    ...changes.flatMap((ch) => [ch.newBlob, ch.oldBlob].filter((b): b is string => b !== null)),
  ];
  const blobs = await readObjects(blobIds, {
    gitDir: opts.gitDir, maxEach: maxBytes, maxTotal: limits.maxTotalBytes,
    describe: (id) => safePath(names.get(id) ?? "unknown file"),
  });

  const session = await ScanSession.open(opts.scanner, limits, opts.signal);
  let hits: Hit[];
  try {
    const c: Ctx = { session, gitDir: opts.gitDir, maxBytes, signal: opts.signal };
    hits = [
      ...(await scanAdded(c, added, blobs)),
      ...(await scanFinal(c, changes, blobs)),
      ...(await scanNamesAndMessages(c, [...added.map((f) => f.path), ...changes.map((ch) => ch.path)], commits)),
    ];
  } finally {
    await session.close();
  }
  if (hits.length === 0) return;
  const first = hits[0]!;
  const findings: SafeFinding[] = hits.slice(0, MAX_REPORTED).map(({ key: _key, ...f }) => f);
  const where = `${first.path}${first.line ? `:${first.line}` : ""}${first.commit ? ` at ${first.commit.slice(0, 12)}` : ""}`;
  throw new PublishError(
    "SECRET_FOUND",
    `push blocked: ${hits.length} possible secret(s), first: rule ${first.rule} in ${first.kind} ${where}`,
    { details: { findings, total: hits.length } },
  );
}
