/**
 * What the header lines of one diff section say about the change, in the terms of `git diff --raw`: the status, the old
 * and new mode, the old and new blob id (abbreviated or full, as the diff printed them) and the names. `wholeDiffProblems`
 * compares them with the real `--raw -z --no-abbrev` output. A value the section does not print is null.
 */
export type Facts = {
  status: "A" | "D" | "M" | "R" | "C";
  /** The similarity of a rename or copy in percent. */
  similarity: number | null;
  /** Names as raw bytes, one character per byte (`keyOf`); null on the side that does not exist. */
  oldName: string | null;
  newName: string | null;
  /** Six octal digits, `000000` for a missing side; null when the section prints no mode (a pure rename or copy). */
  oldMode: string | null;
  newMode: string | null;
  /** From the `index` line; null when the section has none (the blob did not change). */
  oldId: string | null;
  newId: string | null;
  /** The mode printed at the end of the `index` line, which git prints only when the mode did not change. */
  indexMode: string | null;
  /** The section prints a hunk or a `Binary files` line. Without one, an added or deleted file must be the empty blob. */
  body: boolean;
};

export type Info = {
  fileMode: { kind: "new" | "deleted"; mode: string } | null;
  oldMode: string | null;
  newMode: string | null;
  indexMode: string | null;
  oldId: string | null;
  newId: string | null;
  similarity: number | null;
};

export const EMPTY_INFO: Info = { fileMode: null, oldMode: null, newMode: null, indexMode: null, oldId: null, newId: null, similarity: null };

const INDEX = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: ([0-7]{6}))?$/;
const FILE_MODE = /^(deleted|new) file mode ([0-7]{6})$/;

/** The info after one more header line, by the token the line was recognised as. The line has matched that token's pattern. */
export function noteHeader(info: Info, token: string, line: string): Info {
  switch (token) {
    case "idx": {
      const m = INDEX.exec(line)!;
      return { ...info, oldId: m[1]!, newId: m[2]!, indexMode: m[3] ?? null };
    }
    case "oldmode": return { ...info, oldMode: line.slice("old mode ".length) };
    case "newmode": return { ...info, newMode: line.slice("new mode ".length) };
    case "filemode": {
      const m = FILE_MODE.exec(line)!;
      return { ...info, fileMode: { kind: m[1] === "new" ? "new" : "deleted", mode: m[2]! } };
    }
    case "sim100":
    case "sim": return { ...info, similarity: Number(line.slice("similarity index ".length, -1)) };
    default: return info;
  }
}

/** `a` and `b` are the names of the chosen reading of `diff --git` (the rename or copy source and target for a move). */
export function factsOf(info: Info, move: "rename" | "copy" | null, a: string, b: string, body: boolean): Facts {
  const fm = info.fileMode;
  const status = fm !== null ? (fm.kind === "new" ? "A" : "D") : move === "rename" ? "R" : move === "copy" ? "C" : "M";
  const oldMode = fm !== null ? (fm.kind === "new" ? "000000" : fm.mode) : info.oldMode ?? info.indexMode;
  const newMode = fm !== null ? (fm.kind === "new" ? fm.mode : "000000") : info.newMode ?? info.indexMode;
  return {
    status, similarity: info.similarity, oldName: status === "A" ? null : a, newName: status === "D" ? null : b,
    oldMode, newMode, oldId: info.oldId, newId: info.newId, indexMode: info.indexMode, body,
  };
}
