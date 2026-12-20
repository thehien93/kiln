/** One added or removed line of a `-U0` diff. `line` is the line number in the new file (added) or the old one (removed). */
export type PatchLine = { path: string; line: number; text: string; side: "added" | "removed" };

/** Undo git's C-style quoting of a path (`core.quotePath=true`): `\"`, `\\`, `\t`, `\n`, `\ooo`. */
export function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const bytes: number[] = [];
  const body = raw.slice(1, -1);
  const simple: Record<string, number> = { t: 9, n: 10, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else if (next in simple) {
      bytes.push(simple[next] as number);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function headerPath(rest: string): string | undefined {
  const unquoted = unquoteGitPath(rest.replace(/\t$/, "")); // git appends a TAB after a name that has a space
  if (unquoted === "/dev/null") return undefined;
  return unquoted.slice(2); // a/ or b/
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Reads the output of `git diff -U0` and returns every added and removed line with its file and number.
 * Hunk bodies are consumed by the counts in their `@@` header, so a line of content that looks like a header
 * (`+++ b/x` is the added line `++ b/x`) cannot start a new file.
 */
export function parsePatch(text: string): PatchLine[] {
  const lines = text.split("\n");
  const out: PatchLine[] = [];
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let i = 0;
  while (i < lines.length) {
    const l = lines[i] as string;
    if (l.startsWith("diff --git ")) {
      oldPath = undefined;
      newPath = undefined;
      i++;
    } else if (l.startsWith("--- ")) {
      oldPath = headerPath(l.slice(4));
      i++;
    } else if (l.startsWith("+++ ")) {
      newPath = headerPath(l.slice(4));
      i++;
    } else if (HUNK.test(l)) {
      const m = HUNK.exec(l) as RegExpExecArray;
      let removed = m[2] === undefined ? 1 : Number(m[2]);
      let added = m[4] === undefined ? 1 : Number(m[4]);
      let oldLine = Number(m[1]);
      let newLine = Number(m[3]);
      i++;
      while (i < lines.length && (removed > 0 || added > 0)) {
        const body = lines[i] as string;
        i++;
        if (body.startsWith("\\")) continue; // "\ No newline at end of file"
        if (body.startsWith("-") && removed > 0) {
          if (oldPath !== undefined) out.push({ path: oldPath, line: oldLine, text: body.slice(1), side: "removed" });
          oldLine++;
          removed--;
        } else if (body.startsWith("+") && added > 0) {
          if (newPath !== undefined) out.push({ path: newPath, line: newLine, text: body.slice(1), side: "added" });
          newLine++;
          added--;
        }
      }
    } else {
      i++;
    }
  }
  return out;
}
