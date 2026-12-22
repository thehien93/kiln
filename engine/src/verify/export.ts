import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitError, assertSha, hasCommit, runGit, withLock } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { ExportRejectedError, VerifyInputError } from "./errors.ts";
import { checkTar } from "./tar-check.ts";
import type { TarSummary } from "./tar-check.ts";

/**
 * Written to engine.git/info/attributes, which outranks every .gitattributes in the tree (also the base's, for
 * example a `/tests export-ignore` convention): no file is dropped, and none is rewritten by `export-subst`,
 * `text`/`eol`/`crlf` (line endings), `ident`, a `filter` or `working-tree-encoding`. The spec names the first two;
 * the others are the same hole: `git archive` converts blobs like a checkout, so the export must be the blob byte for byte.
 */
export const ATTRIBUTES = "* -export-ignore -export-subst -text -crlf -eol -ident -filter -working-tree-encoding\n";

export const EXPORT_LIMITS = { maxBytes: 512 * 1024 * 1024, maxEntries: 200_000 } as const;

export interface ExportOptions {
  /** Cap on the tar stream and on the sum of file sizes (default 512 MiB). */
  maxBytes?: number;
  maxEntries?: number;
  /** Cap on the estimated integrity listing of the tree (default `EXPORT_LISTING_BUDGET`, 48 MiB). */
  maxListingBytes?: number;
}

export interface Export {
  sha: string;
  /** The tar stream of exactly this commit, without .git. Already checked with checkTar. */
  tar: Buffer;
  summary: TarSummary;
}

async function ensureAttributes(project: ProjectGit): Promise<void> {
  const file = join(project.engineGit, "info", "attributes");
  const current = await readFile(file, "utf8").catch(() => undefined);
  if (current === ATTRIBUTES) return;
  await mkdir(join(project.engineGit, "info"), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, ATTRIBUTES, { mode: 0o644 });
  await rename(tmp, file);
}

/**
 * Spec 7.4: `git archive <sha>` from engine.git with export-ignore and export-subst neutralized. Runs on the
 * host with git only (no hook, filter or config of the repo is used: runGit pins them), and the output is
 * only data; it is not extracted here. The tar is checked as hostile input before it is returned.
 */
export async function exportTree(project: ProjectGit, sha: string, opts: ExportOptions = {}): Promise<Export> {
  return await archive(project, sha, opts, true);
}

/** The same export for a tree object written in engine.git (the /grader tree of grader-files.ts), which is not a commit. */
export async function exportTreeObject(project: ProjectGit, treeId: string, opts: ExportOptions = {}): Promise<Export> {
  return await archive(project, treeId, opts, false);
}

async function archive(project: ProjectGit, oid: string, opts: ExportOptions, commit: boolean): Promise<Export> {
  const sha = assertSha(oid);
  const maxBytes = opts.maxBytes ?? EXPORT_LIMITS.maxBytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 1024) throw new VerifyInputError("maxBytes must be an integer of at least 1024");
  await withLock(project.lockPath, async () => {
    if (commit && !(await hasCommit(project.engineGit, sha))) throw new VerifyInputError(`commit ${sha} is not in engine.git`);
    await ensureAttributes(project);
  });
  const r = await runGit(["archive", "--format=tar", sha], { gitDir: project.engineGit, maxOutputBytes: maxBytes + 64 * 1024 * 1024 }).catch((e: unknown) => {
    // git itself refuses a tree with a .git component or another invalid path: that is the head's fault, not the host's.
    if (e instanceof GitError && e.code === "GIT_FAILED" && /invalid path/.test(e.stderr)) throw new ExportRejectedError(`git archive refused the tree: ${e.stderr.slice(0, 200)}`);
    if (e instanceof GitError && e.code === "OUTPUT_LIMIT") throw new ExportRejectedError(`the export is larger than ${maxBytes} bytes`);
    throw e;
  });
  const summary = checkTar(r.stdout, { maxBytes, maxEntries: opts.maxEntries ?? EXPORT_LIMITS.maxEntries, ...(opts.maxListingBytes === undefined ? {} : { maxListingBytes: opts.maxListingBytes }) });
  return { sha, tar: r.stdout, summary };
}
