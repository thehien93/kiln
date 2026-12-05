import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { GitError, assertAbsoluteDir, assertSha, runGit } from "../git/index.ts";
import { layoutAdded, parseAddedFiles, type AddedFile } from "./diff-parse.ts";
import { PINNED_DIFF_FLAGS, PINNED_GLOBAL } from "./diff-pins.ts";
import { PublishError, safePath } from "./errors.ts";
import { readObjects } from "./git-objects.ts";
import { commitsInRange, diffOrigin } from "./range.ts";
import { rawChanges, type RawChange } from "./raw-diff.ts";
import { DEFAULT_SCAN_LIMITS, ScanSession, assertScannerRef, type ScannerRef, type ScanLimits } from "./scan-pool.ts";

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const MAX_REPORTED = 20;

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

// More findings than this in one push is a block on its own: the list is not kept.
const MAX_FINDINGS = 1000;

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
  /** Findings the scanner has reported so far in this push. */
  reported: number;
}

async function scanHits(c: Ctx, text: string, scanPath: string, ctx: Omit<SafeFinding, "rule" | "line">): Promise<Hit[]> {
  if (c.signal?.aborted) throw new PublishError("ABORTED", "the task lock was lost; scan stopped");
  const raw = await c.session.scan(text, scanPath);
  c.reported += raw.length;
  if (c.reported > MAX_FINDINGS) {
    throw new PublishError("SECRET_FOUND", `push blocked: the scanner reported more than ${MAX_FINDINGS} findings (last in ${safePath(scanPath)})`, {
      details: { total: c.reported, findings: [] },
    });
  }
  return raw.map((r) => toHit(r, ctx));
}

/**
 * A file as the scanner should see it. Text is decoded as UTF-8. A file with a
 * NUL byte is scanned twice: as latin1 (plain binary), and with its NUL bytes
 * removed, which turns UTF-16 and UTF-32 of ASCII text, little or big endian,
 * with or without a BOM, into the ASCII text itself. One rule covers them all.
 */
async function scanBlob(c: Ctx, buf: Buffer, path: string, ctx: Omit<SafeFinding, "rule" | "line">): Promise<Hit[]> {
  if (!buf.includes(0)) return await scanHits(c, buf.toString("utf8"), path, ctx);
  const raw = await scanHits(c, buf.toString("latin1"), path, ctx);
  const stripped = Buffer.from(buf.filter((b) => b !== 0)).toString("latin1");
  if (stripped === "") return raw;
  const seen = new Set(raw.map((h) => h.key));
  return [...raw, ...(await scanHits(c, stripped, path, ctx)).filter((h) => !seen.has(h.key))];
}

/** What each commit added, at real line numbers. A changed binary file is scanned whole. */
async function scanAdded(c: Ctx, files: AddedFile[], blobs: Map<string, Buffer>): Promise<Hit[]> {
  const hits: Hit[] = [];
  // A merge commit reports its diff once per parent: scan the same added text once.
  const seen = new Set<string>();
  for (const f of files) {
    const ctx = { commit: f.commit, path: safePath(f.path), kind: "added" as const };
    let found: Hit[];
    if (f.binary) {
      if (f.newBlob === null) continue;
      const buf = blobs.get(f.newBlob)!;
      const id = `${f.commit}\0${f.path}\0${f.newBlob}`;
      if (seen.has(id)) continue;
      seen.add(id);
      found = await scanBlob(c, buf, f.path, ctx);
    } else {
      if (f.addedBytes > c.maxBytes) throw unscannable(`added text over ${c.maxBytes} bytes`, f);
      if (f.added.size === 0) continue;
      const text = layoutAdded(f.added);
      const id = `${f.commit}\0${f.path}\0${createHash("sha256").update(text).digest("hex")}`;
      if (seen.has(id)) continue;
      seen.add(id);
      found = text === "" ? [] : await scanHits(c, text, f.path, ctx);
    }
    for (const h of found) hits.push(h);
  }
  return hits;
}

/** The text each touched file ends with, so a secret built over several commits is found; what base already had is not a finding. */
async function scanFinal(c: Ctx, changes: RawChange[], blobs: Map<string, Buffer>): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const ch of changes) {
    if (ch.newBlob === null) continue;
    const ctx = { commit: null, path: safePath(ch.path), kind: "final" as const };
    let found = await scanBlob(c, blobs.get(ch.newBlob)!, ch.path, ctx);
    if (found.length > 0 && ch.oldBlob !== null) {
      found = newOnly(found, await scanBlob(c, blobs.get(ch.oldBlob)!, ch.path, ctx));
    }
    for (const h of found) hits.push(h);
  }
  return hits;
}

async function scanNamesAndMessages(c: Ctx, paths: readonly string[], commits: readonly string[]): Promise<Hit[]> {
  const hits: Hit[] = [];
  for (const chunk of chunkLines([...new Set(paths)], c.maxBytes)) {
    for (const h of await scanHits(c, chunk, "(file names)", { commit: null, path: "(file names)", kind: "name" })) hits.push(h);
  }
  const objects = await readObjects(commits, {
    gitDir: c.gitDir, maxEach: c.maxBytes, maxTotal: DEFAULT_SCAN_LIMITS.maxTotalBytes,
    describe: (id) => `commit ${id.slice(0, 12)}`,
  });
  for (const id of commits) {
    // The whole object: message, author and committer names and emails.
    const text = objects.get(id)!.toString("utf8");
    for (const h of await scanHits(c, text, "(commit message)", { commit: id, path: "(commit message)", kind: "message" })) hits.push(h);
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
/** The scanner is executed code: it may not come from the project's own directory (engine.git, mirror.git and whatever sits beside them). */
function assertScannerOutsideProject(repoDir: string, ref: ScannerRef): void {
  // realpath of the nearest ancestor that exists, so a symlinked tmp dir or a missing file compares correctly.
  const real = (p: string): string => {
    const abs = resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      const parent = dirname(abs);
      return parent === abs ? abs : resolve(real(parent), abs.slice(parent.length + 1));
    }
  };
  const project = real(dirname(repoDir));
  const mod = real(ref.modulePath);
  if (mod === project || mod.startsWith(project + sep)) {
    throw new PublishError("INVALID_ARGUMENT", "scanner.modulePath must be the engine's own copy, not a file inside the project directory");
  }
}

export async function assertNoSecrets(opts: SecretScanOptions): Promise<void> {
  assertAbsoluteDir(opts.gitDir, "git dir");
  assertSha(opts.base, "base sha");
  assertSha(opts.head, "head sha");
  assertScannerRef(opts.scanner);
  assertScannerOutsideProject(opts.gitDir, opts.scanner);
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
    const c: Ctx = { session, gitDir: opts.gitDir, maxBytes, signal: opts.signal, reported: 0 };
    hits = [];
    const parts = [
      await scanAdded(c, added, blobs),
      await scanFinal(c, changes, blobs),
      await scanNamesAndMessages(c, [...added.map((f) => f.path), ...changes.map((ch) => ch.path)], commits),
    ];
    for (const part of parts) for (const h of part) hits.push(h);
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
