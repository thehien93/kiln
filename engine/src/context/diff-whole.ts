import { createHash } from "node:crypto";
import { MAX_DIFF_BYTES, parseDiff } from "./diff-lines.ts";
import type { DiffSection } from "./diff-lines.ts";

/**
 * Proof that a diff is whole. `parseDiff` cannot see a diff that was cut where the rest looks complete (see
 * `UNSEEN_CUTS`), so the caller also asks git for two summaries of the SAME change and this function compares all three:
 *
 *   diff:    git diff        <opts> <base> <head>
 *   numstat: git diff --numstat -z <opts> <base> <head>
 *   raw:     git diff --raw -z --no-abbrev <opts> <base> <head>
 *
 * `<opts>` is the same in all three (for example `-M`, `-C --find-copies-harder`, `--full-index` or nothing), run in the same
 * repository with the same config, and never `--binary`. The one exception: `--unified` (`-U<n>`) may be given to the diff
 * (it only changes the context lines) and is NEVER given to the two summaries, because with it git prints a patch after the
 * raw or numstat records. Such a summary is refused (a patch is not a record it knows). Pass the bytes of the three outputs;
 * each command must have exited 0.
 *
 * It returns the list of differences: empty when the diff is whole, never throws. Both summaries are parsed strictly: a
 * record it does not know is a difference. It compares, entry by entry and in order: the number of entries, the status
 * (A, D, M, R, C; a type change T is one raw entry and two sections, deleted then new), the paths, the modes, whether the
 * blob changed (the old and new ids from `--raw` against the `index` line, so a section without an index line must have
 * the same blob on both sides), the added and removed counts, and binary (`-`).
 *
 * Limits, applied before anything is read: the diff is at most `MAX_DIFF_BYTES` (8 MiB), and `--numstat` and `--raw` at most
 * `MAX_SUMMARY_BYTES` (16 MiB) each: a diff of 8 MiB has at most about 150,000 sections. `--raw` prints 102 bytes (sha1) or
 * 160 bytes (sha256) per file with a one-character path. With sha1 that is under 16 MiB. A sha256 repository with that many files
 * is refused, which is accepted. Over a limit the answer is a problem that names it, never a partial check. A single
 * `diff --git` or `Binary files` line is limited too (`MAX_NAMES_LINE`, in `diff-paths.ts`).
 *
 * WHAT THIS DOES NOT PROVE (`NOT_PROVED`, pinned by a test that changes each item on a real diff and finds no problem). The
 * ids are compared with `--raw`, but nothing here reads the blobs, so the content is never checked against them:
 *   1. the text, the order and the kind (context, `+`, `-`) of the hunk lines when the counts stay the same (a swap of a `-` and a `+` line, of two `+` lines, or of a change line and a context line keeps every count);
 *   2. the start line numbers of a hunk header and the text after the closing @@;
 *   3. a `\ No newline at end of file` marker: its presence and its place (also in the middle of a hunk, and the last line of the diff);
 *   4. the order of the hunks of one file.
 * A caller that needs these gives `--raw`'s blob ids to a check of the content (`git cat-file`, `git apply --check`), not to this.
 */
export type GitSummaries = { numstat: Buffer; raw: Buffer };

/** The largest `--numstat -z` or `--raw -z` output read. */
export const MAX_SUMMARY_BYTES = 16 * 1024 * 1024;

/** What `wholeDiffProblems` does not prove; each item is changed on a real diff by a test, and the head comment above lists the same. */
export const NOT_PROVED: readonly string[] = [
  "the text, the order and the kind (context, `+`, `-`) of the hunk lines when the counts stay the same",
  "the start line numbers of a hunk header and the text after the closing @@",
  "a `\\ No newline at end of file` marker: its presence and its place",
  "the order of the hunks of one file",
];

type Raw = { oldMode: string; newMode: string; oldId: string; newId: string; status: string; score: number | null; paths: string[] };
type Row = { added: string; removed: string; paths: string[] };

const RAW_HEADER = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ADMTRC])(\d{1,3})?$/;
const NUMSTAT_ROW = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;
const tokens = (b: Buffer): string[] => (b.length === 0 ? [] : b.toString("latin1").split("\0"));

function parseRaw(buf: Buffer, problems: string[]): Raw[] {
  const out: Raw[] = [];
  const t = tokens(buf);
  if (t.length > 0 && t.pop() !== "") { problems.push("--raw -z output does not end with a NUL"); return out; }
  for (let i = 0; i < t.length;) {
    const m = RAW_HEADER.exec(t[i]!);
    const two = m !== null && (m[5] === "R" || m[5] === "C");
    const paths = t.slice(i + 1, i + (two ? 3 : 2));
    if (m === null || paths.length !== (two ? 2 : 1) || paths.some((p) => p === "") || (!two && m[6] !== undefined) || (two && m[6] === undefined)) {
      problems.push(`--raw -z: unexpected record at token ${i}`);
      return out;
    }
    out.push({ oldMode: m[1]!, newMode: m[2]!, oldId: m[3]!, newId: m[4]!, status: m[5]!, score: m[6] === undefined ? null : Number(m[6]), paths });
    i += 1 + paths.length;
  }
  return out;
}

function parseNumstat(buf: Buffer, problems: string[]): Row[] {
  const out: Row[] = [];
  const t = tokens(buf);
  if (t.length > 0 && t.pop() !== "") { problems.push("--numstat -z output does not end with a NUL"); return out; }
  for (let i = 0; i < t.length;) {
    const m = NUMSTAT_ROW.exec(t[i]!);
    if (m === null) { problems.push(`--numstat -z: unexpected record at token ${i}`); return out; }
    const move = m[3] === "";
    const paths = move ? t.slice(i + 1, i + 3) : [m[3]!];
    if (paths.length !== (move ? 2 : 1) || paths.some((p) => p === "")) { problems.push(`--numstat -z: a rename without its two paths at token ${i}`); return out; }
    out.push({ added: m[1]!, removed: m[2]!, paths });
    i += move ? 3 : 1;
  }
  return out;
}

/** The sections of one raw entry: two for a type change (deleted, then new), else one. */
function takeSections(r: Raw, sections: readonly DiffSection[], at: number): DiffSection[] {
  return sections.slice(at, at + (r.status === "T" ? 2 : 1));
}

const emptyBlob = (id: string): boolean => id === createHash(id.length === 64 ? "sha256" : "sha1").update("blob 0\0").digest("hex");

/** An added or deleted file whose section prints no hunk and no Binary line is an empty file: its blob must be the empty blob. */
function bodyProblems(r: Raw, secs: readonly DiffSection[]): string[] {
  const out: string[] = [];
  for (const sec of secs) {
    const f = sec.facts;
    if (f.body || (f.status !== "A" && f.status !== "D")) continue;
    const id = f.status === "A" ? r.newId : r.oldId;
    if (!emptyBlob(id)) out.push(`${JSON.stringify(r.paths)}: the section has no content lines but the ${f.status === "A" ? "new" : "old"} blob is not empty`);
  }
  return out;
}

function combine(secs: readonly DiffSection[]): { added: number; removed: number; binary: boolean; contentChanged: boolean } {
  return {
    added: secs.reduce((n, x) => n + x.added, 0), removed: secs.reduce((n, x) => n + x.removed, 0),
    binary: secs.some((x) => x.binary), contentChanged: secs.some((x) => x.contentChanged),
  };
}

/** Every mode on a header line against `--raw`: the first old mode and the last new mode (a type change is a deleted and a new section, whose other sides are fixed at 000000), and the mode of an index line, which git prints only for a mode that did not change. */
function modeProblems(r: Raw, secs: readonly DiffSection[]): string[] {
  const first = secs[0]!.facts;
  const last = secs[secs.length - 1]!.facts;
  const out: string[] = [];
  const known = first.oldMode !== null && last.newMode !== null;
  if (known ? first.oldMode !== r.oldMode || last.newMode !== r.newMode : r.oldMode !== r.newMode) out.push(`modes ${first.oldMode}..${last.newMode} in the diff, ${r.oldMode}..${r.newMode} in --raw`);
  for (const { facts: f } of secs) {
    if (f.indexMode !== null && (f.oldMode !== f.indexMode || f.newMode !== f.indexMode)) out.push(`the index line mode ${f.indexMode} of ${JSON.stringify(r.paths)} is not the mode on both sides (${f.oldMode}..${f.newMode})`);
  }
  return out;
}

/** Every id of every index line against `--raw`: an id is a prefix of the raw one, or all zeros for the side that does not exist (a type change has both). */
function idProblems(r: Raw, secs: readonly DiffSection[]): string[] {
  const zero = "0".repeat(r.oldId.length);
  const out: string[] = [];
  secs.forEach((sec, j) => {
    const f = sec.facts;
    if (f.oldId === null || f.newId === null) return;
    const [want0, want1] = r.status === "T" ? (j === 0 ? [r.oldId, zero] : [zero, r.newId]) : [r.oldId, r.newId];
    if (!want0.startsWith(f.oldId) || !want1.startsWith(f.newId)) out.push(`the index line ${f.oldId}..${f.newId} of ${JSON.stringify(r.paths)} does not match the blob ids of --raw`);
  });
  return out;
}

function entryProblems(r: Raw, row: Row, secs: readonly DiffSection[]): string[] {
  const p: string[] = [];
  const want = r.status === "T" ? 2 : 1;
  if (secs.length !== want) return [`entry ${JSON.stringify(r.paths)}: the diff has ${secs.length} sections for it, expected ${want}`];
  const first = secs[0]!.facts;
  const last = secs[want - 1]!.facts;
  if (r.status === "T") {
    if (first.status !== "D" || last.status !== "A" || first.oldName !== last.newName) p.push("a type change must be a deleted section and a new section of the same name");
  } else if (first.status !== r.status) p.push(`status ${first.status} in the diff, ${r.status} in --raw`);
  if (r.score !== (r.status === "R" || r.status === "C" ? first.similarity : null)) p.push(`similarity ${first.similarity} in the diff, ${r.score} in --raw`);
  const names = r.status === "A" ? [last.newName] : r.status === "D" ? [first.oldName] : r.status === "R" || r.status === "C" ? [first.oldName, first.newName] : [first.oldName];
  if (names.join("\0") !== r.paths.join("\0")) p.push(`paths ${JSON.stringify(names)} in the diff, ${JSON.stringify(r.paths)} in --raw`);
  if (row.paths.join("\0") !== r.paths.join("\0")) p.push(`paths ${JSON.stringify(row.paths)} in --numstat, ${JSON.stringify(r.paths)} in --raw`);
  p.push(...modeProblems(r, secs));
  p.push(...bodyProblems(r, secs));
  const c = combine(secs);
  const blobChanged = r.oldId !== r.newId;
  if (blobChanged !== c.contentChanged) p.push(`the blob ${blobChanged ? "changed" : "is the same"} in --raw and the diff has ${c.contentChanged ? "an" : "no"} index line`);
  else p.push(...idProblems(r, secs));
  if (row.added === "-" || row.removed === "-") {
    if (row.added !== row.removed) p.push("--numstat: only one of the two counts is `-`");
    else if (!c.binary && c.contentChanged) p.push("--numstat says binary, the diff has no Binary files line");
  } else if (c.binary || String(c.added) !== row.added || String(c.removed) !== row.removed) {
    p.push(`counts +${c.added} -${c.removed}${c.binary ? " binary" : ""} in the diff, +${row.added} -${row.removed} in --numstat`);
  }
  return p;
}

export function wholeDiffProblems(diff: string, git: GitSummaries): string[] {
  if (Buffer.byteLength(diff, "utf8") > MAX_DIFF_BYTES) return [`the diff is over ${MAX_DIFF_BYTES} bytes`];
  if (git.numstat.length > MAX_SUMMARY_BYTES) return [`--numstat -z output is over ${MAX_SUMMARY_BYTES} bytes`];
  if (git.raw.length > MAX_SUMMARY_BYTES) return [`--raw -z output is over ${MAX_SUMMARY_BYTES} bytes`];
  const parsed = parseDiff(diff);
  if (parsed.sections === undefined) return [`the diff is not plain git diff text: ${parsed.problem}`];
  const problems: string[] = [];
  const raw = parseRaw(git.raw, problems);
  const rows = parseNumstat(git.numstat, problems);
  if (problems.length > 0) return problems;
  if (raw.length !== rows.length) return [`--raw has ${raw.length} entries and --numstat ${rows.length}`];
  let at = 0;
  raw.forEach((r, i) => {
    const secs = takeSections(r, parsed.sections, at);
    at += secs.length;
    problems.push(...entryProblems(r, rows[i]!, secs));
  });
  if (at !== parsed.sections.length) problems.push(`the diff has ${parsed.sections.length} sections, git lists ${at}`);
  return problems;
}
