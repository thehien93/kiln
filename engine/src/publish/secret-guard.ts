import { GitError, assertAbsoluteDir, assertSha, runGit } from "../git/index.ts";
import { commitsInRange } from "./ci-guard.ts";
import { parseAddedFiles, layoutAdded, type AddedFile } from "./diff-parse.ts";
import { PublishError, safePath } from "./errors.ts";

/**
 * The shape of the kit scanner's `scanText` (kit/templates/.kiln/lib/secret-scan.mjs):
 * findings carry `rule` and `line` and never the matched text. Only those two
 * fields are read, and only after a shape check.
 */
export type ScanFn = (text: string, options: { path: string }) => readonly unknown[] | Promise<readonly unknown[]>;

export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const MAX_REPORTED = 20;

// Pinned the way read.ts pins them: a PR's own .gitattributes (`*.env binary`) or
// diff config must not turn added text into "Binary files differ".
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const DIFF_PINS: readonly string[] = [
  "diff.noprefix=false", "diff.mnemonicPrefix=false", "diff.srcPrefix=a/", "diff.dstPrefix=b/",
  "diff.suppressBlankEmpty=false", "diff.renames=false", "diff.context=0", "diff.interHunkContext=0",
  "diff.algorithm=myers", "diff.ignoreSubmodules=none", "diff.submodule=short", "diff.relative=false",
  "core.quotePath=true", "color.ui=false", "color.diff=false",
].flatMap((kv) => ["-c", kv]);

export interface SecretScanOptions {
  gitDir: string;
  base: string;
  head: string;
  /** Commits the remote already has are skipped; pass the remote head when it exists locally. */
  alreadyPushed?: readonly string[];
  scan: ScanFn;
  /** Largest text a single file may add, and the largest binary blob read. Default 5 MiB. */
  maxFileBytes?: number;
}

export interface SafeFinding {
  commit: string;
  path: string;
  rule: string;
  line: number | null;
}

function unscannable(reason: string, f?: AddedFile): PublishError {
  const where = f ? ` (${safePath(f.path)} in ${f.commit.slice(0, 12)})` : "";
  return new PublishError("UNSCANNABLE", `push blocked: content cannot be scanned: ${reason}${where}`, {
    details: { reason, ...(f ? { path: safePath(f.path), commit: f.commit } : {}) },
  });
}

/** Copy only a rule name and a line number out of an untrusted finding. */
function safeFinding(raw: unknown, f: AddedFile): SafeFinding {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const rule = typeof o["rule"] === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(o["rule"]) ? o["rule"] : "unknown";
  const line = typeof o["line"] === "number" && Number.isInteger(o["line"]) && o["line"] > 0 ? o["line"] : null;
  return { commit: f.commit, path: safePath(f.path), rule, line };
}

async function textOf(gitDir: string, f: AddedFile, maxBytes: number): Promise<string | null> {
  if (f.binary) {
    if (f.newBlob === null) return null;
    try {
      const blob = await runGit(["cat-file", "blob", f.newBlob], { gitDir, maxOutputBytes: maxBytes });
      return blob.stdout.toString("latin1");
    } catch (e) {
      if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw unscannable(`binary file over ${maxBytes} bytes`, f);
      throw e;
    }
  }
  if (f.addedBytes > maxBytes) throw unscannable(`added text over ${maxBytes} bytes`, f);
  return f.added.size === 0 ? null : layoutAdded(f.added);
}

async function diffOf(gitDir: string, commits: readonly string[]): Promise<string> {
  try {
    const r = await runGit(
      [
        ...DIFF_PINS, `--attr-source=${EMPTY_TREE}`,
        "diff-tree", "--stdin", "-r", "-m", "--root", "-p", "--unified=0", "--full-index", "--no-renames",
        "--no-color", "--no-ext-diff", "--no-textconv",
      ],
      { gitDir, input: `${commits.join("\n")}\n`, maxOutputBytes: MAX_DIFF_BYTES },
    );
    return r.stdout.toString("utf8");
  } catch (e) {
    if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw unscannable(`diff over ${MAX_DIFF_BYTES} bytes`);
    throw e;
  }
}

/**
 * Scan the lines added by every commit the remote does not have yet. Rules:
 * text files: added lines only, at their real line numbers; binary files
 * (git's own test, attributes ignored): the whole blob decoded as latin1;
 * any file over `maxFileBytes`, or a diff over 64 MiB: the push is blocked,
 * because content that cannot be scanned is not assumed clean.
 */
export async function assertNoSecrets(opts: SecretScanOptions): Promise<void> {
  assertAbsoluteDir(opts.gitDir, "git dir");
  assertSha(opts.base, "base sha");
  assertSha(opts.head, "head sha");
  const maxBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const commits = await commitsInRange(opts.gitDir, opts.base, opts.head, opts.alreadyPushed ?? []);
  if (commits.length === 0) return;

  const findings: SafeFinding[] = [];
  for (const f of parseAddedFiles(await diffOf(opts.gitDir, commits))) {
    const text = await textOf(opts.gitDir, f, maxBytes);
    if (text === null || text === "") continue;
    let raw: readonly unknown[];
    try {
      raw = await opts.scan(text, { path: f.path });
    } catch {
      // The thrown message could quote the text it was scanning.
      throw new PublishError("SCANNER_FAILED", `push blocked: the secret scanner failed on ${safePath(f.path)}`, {
        details: { path: safePath(f.path), commit: f.commit },
      });
    }
    if (!Array.isArray(raw)) {
      throw new PublishError("SCANNER_FAILED", "push blocked: the secret scanner returned something that is not a list");
    }
    for (const r of raw) findings.push(safeFinding(r, f));
  }
  if (findings.length === 0) return;
  const first = findings[0]!;
  throw new PublishError(
    "SECRET_FOUND",
    `push blocked: ${findings.length} possible secret(s) in added lines, first: rule ${first.rule} in ${first.path}${first.line ? `:${first.line}` : ""} at ${first.commit.slice(0, 12)}`,
    { details: { findings: findings.slice(0, MAX_REPORTED), total: findings.length } },
  );
}
