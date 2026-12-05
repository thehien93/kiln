// Parser for `git diff-tree --stdin -p --unified=0` output: for each commit and
// file, the lines the commit added, at their real line numbers.

export interface AddedFile {
  commit: string;
  path: string;
  /** True when git calls the file binary: there are no hunks, only the blob id. */
  binary: boolean;
  /** Blob id after the change; null for a deletion. */
  newBlob: string | null;
  /** New-file line number (1-based) to added text. */
  added: ReadonlyMap<number, string>;
  addedBytes: number;
}

const COMMIT_RE = /^([0-9a-f]{40})(?: \(from [0-9a-f]{40}\))?$/;
const HUNK_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const ZERO_BLOB_RE = /^0+$/;
// Padding a file out to a far-away line costs memory; past this the file counts as oversized.
const MAX_LINE_NUMBER = 1_000_000;

const SIMPLE_ESCAPES: Readonly<Record<string, number>> = {
  a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92,
};

/** Undo git's C-style quoting of a path (`"a\tb"`, `"caf\303\251"`). */
export function unquoteGitPath(quoted: string): string {
  const bytes: number[] = [];
  const body = quoted.slice(1, quoted.endsWith('"') ? -1 : undefined);
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else if (next in SIMPLE_ESCAPES) {
      bytes.push(SIMPLE_ESCAPES[next]!);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * `diff --git a/P b/P`. The two sides are equal because renames are off, so an
 * unquoted header splits at its middle even when P holds spaces.
 */
export function pathFromDiffHeader(rest: string): string | null {
  if (rest.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (!m) return null;
    const p = unquoteGitPath(`"${m[1]}"`);
    return p.startsWith("a/") ? p.slice(2) : null;
  }
  const len = (rest.length - 5) / 2;
  if (!Number.isInteger(len) || len < 1) return null;
  const left = rest.slice(0, 2 + len);
  return left.startsWith("a/") ? left.slice(2) : null;
}

interface Builder {
  file: { commit: string; path: string; binary: boolean; newBlob: string | null; addedBytes: number };
  added: Map<number, string>;
}

function finish(b: Builder): AddedFile {
  return { ...b.file, added: b.added };
}

export function parseAddedFiles(output: string): AddedFile[] {
  const files: AddedFile[] = [];
  let commit = "";
  let cur: Builder | null = null;
  let inHunk = false;
  let line = 0;

  const flush = (): void => {
    if (cur) files.push(finish(cur));
    cur = null;
  };

  for (const l of output.split("\n")) {
    if (inHunk && cur) {
      if (l.startsWith("+")) {
        if (line <= MAX_LINE_NUMBER) {
          const text = l.slice(1);
          cur.added.set(line, text);
          cur.file.addedBytes += Buffer.byteLength(text) + 1;
        } else {
          cur.file.addedBytes = Number.POSITIVE_INFINITY;
        }
        line++;
        continue;
      }
      if (l.startsWith("-") || l.startsWith("\\")) continue;
      inHunk = false;
    }
    const c = COMMIT_RE.exec(l);
    if (c) {
      flush();
      commit = c[1]!;
    } else if (l.startsWith("diff --git ")) {
      flush();
      const path = pathFromDiffHeader(l.slice("diff --git ".length));
      if (path !== null) {
        cur = { file: { commit, path, binary: false, newBlob: null, addedBytes: 0 }, added: new Map() };
      }
    } else if (cur) {
      const idx = /^index [0-9a-f]+\.\.([0-9a-f]+)/.exec(l);
      const hunk = HUNK_RE.exec(l);
      if (idx) cur.file.newBlob = ZERO_BLOB_RE.test(idx[1]!) ? null : idx[1]!;
      else if (l.startsWith("Binary files ") || l === "GIT binary patch") cur.file.binary = true;
      else if (hunk) {
        inHunk = true;
        line = Number(hunk[1]) + (hunk[2] === "0" ? 1 : 0);
      }
    }
  }
  flush();
  return files;
}

/** Added lines laid out at their line numbers, so a finding reports a real line and a PEM block stays contiguous. */
export function layoutAdded(added: ReadonlyMap<number, string>): string {
  const lines: string[] = [];
  for (const [n, text] of added) {
    while (lines.length < n - 1) lines.push("");
    lines[n - 1] = text;
  }
  return lines.join("\n");
}
