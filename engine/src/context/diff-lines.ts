/**
 * An allow-list check of `git diff` text (spec 5.6: the evaluator gets a diff, never a commit message). Every
 * line must be one git prints in a diff: a file header, a hunk header, a hunk line counted against its
 * header, or binary patch data checked line by line. Anything else, in front of, between or after the
 * sections, is refused, so free text of any kind cannot ride along.
 *
 * What it cannot see: text inside a hunk or a file name is code or path data and is accepted as such (it is
 * fenced in the brief). A binary data line is checked by its length against its first character, not decoded (the `literal N` size is the
 * uncompressed size, so it says nothing about the data lines).
 */
const HEADERS: readonly RegExp[] = [
  /^index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: [0-7]{6})?$/,
  /^(?:old|new) mode [0-7]{6}$/,
  /^(?:deleted|new) file mode [0-7]{6}$/,
  /^similarity index \d{1,3}%$/,
  /^rename (?:from|to) .+$/,
  /^copy (?:from|to) .+$/,
  /^Binary files .+ differ$/,
];
const OLD_FILE = /^--- (?:\/dev\/null|a\/.+)$/;
const NEW_FILE = /^\+\+\+ (?:\/dev\/null|b\/.+)$/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/;
const BINARY_BLOCK = /^(?:literal|delta) (\d+)$/;
const BASE85 = /^[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]*$/;

/** Reason the first offending line is not git diff text, or undefined when every line is. */
export function diffProblem(diff: string): string | undefined {
  if (diff === "") return undefined;
  const lines = diff.split("\n");
  if (lines.pop() !== "") return "does not end with a newline";
  let hunk: { old: number; new: number } | null = null;
  let binary: { blockOpen: boolean } | null = null;
  let section = false; // a `diff --git` line was seen
  let afterOld = false; // the previous line was `--- `
  let lastHunkLine = false;
  for (const [i, line] of lines.entries()) {
    const at = `line ${i + 1}`;
    if (hunk !== null) {
      const c = line[0];
      if (c === "\\" && lastHunkLine && /^\\ No newline at end of file$/.test(line)) { lastHunkLine = false; continue; }
      if (hunk.old + hunk.new > 0 && (c === " " || c === "-" || c === "+")) {
        if (c !== "+") hunk.old--;
        if (c !== "-") hunk.new--;
        if (hunk.old < 0 || hunk.new < 0) return `${at}: hunk is longer than its header says`;
        lastHunkLine = true;
        continue;
      }
      if (hunk.old !== 0 || hunk.new !== 0) return `${at}: hunk is shorter than its header says`;
      hunk = null;
      lastHunkLine = false;
    }
    if (binary !== null) {
      const b = BINARY_BLOCK.exec(line);
      if (!binary.blockOpen && b !== null) { binary = { blockOpen: true }; continue; }
      if (binary.blockOpen && line === "") { binary = { blockOpen: false }; continue; }
      if (binary.blockOpen && BASE85.test(line)) {
        const bytes = line.charCodeAt(0) <= 90 ? line.charCodeAt(0) - 64 : line.charCodeAt(0) - 70;
        if (line.length !== 1 + 5 * Math.ceil(bytes / 4)) return `${at}: binary data line has the wrong length`;
        continue;
      }
      if (binary.blockOpen) return `${at}: not binary patch data`;
      binary = null;
    }
    if (afterOld) {
      if (!NEW_FILE.test(line)) return `${at}: a \`---\` line must be followed by \`+++\``;
      afterOld = false;
      continue;
    }
    if (line.startsWith("diff --git ") && line.length > 12) { section = true; continue; }
    if (!section) return `${at}: the diff must start with \`diff --git\``;
    if (HEADERS.some((r) => r.test(line))) continue;
    if (OLD_FILE.test(line)) { afterOld = true; continue; }
    if (line === "GIT binary patch") { binary = { blockOpen: false }; continue; }
    const h = HUNK.exec(line);
    if (h !== null) { hunk = { old: Number(h[1] ?? 1), new: Number(h[2] ?? 1) }; lastHunkLine = false; continue; }
    return `${at}: not a git diff line`;
  }
  if (hunk !== null && (hunk.old !== 0 || hunk.new !== 0)) return "ends inside a hunk";
  if (binary?.blockOpen === true) return "ends inside a binary block";
  return afterOld ? "ends after a `---` line" : undefined;
}
