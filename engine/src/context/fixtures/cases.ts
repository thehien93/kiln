import { chmodSync, copyFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { bin, COPY, lines, MOVE, mv, nested, reorder, w } from "./real-diff.ts";
import type { Kind } from "./real-diff.ts";

// Every combination of header and content that git prints, as real repos (L82). Names sort between `0first.txt` and
// `zzlast.txt`, so `inPosition` can put a case first, in the middle or last of a diff.
const x = (d: string, f: string): void => chmodSync(join(d, f), 0o755);
const rm = (d: string, f: string): void => unlinkSync(join(d, f));
const cp = (d: string, a: string, b: string): void => copyFileSync(join(d, a), join(d, b));
const t = (n = 20): string => lines(n);
const t2 = (): string => lines(21);
const e = Buffer.alloc(0);

export const CASES: Kind[] = [
  // mode change with text, binary and empty content
  { name: "mode change, text", setup: (d) => w(d, "a", t()), change: (d) => x(d, "a") },
  { name: "mode change with text edit", setup: (d) => w(d, "a", t()), change: (d) => { x(d, "a"); w(d, "a", t2()); } },
  { name: "mode change, binary", setup: (d) => w(d, "a", bin(3)), change: (d) => x(d, "a") },
  { name: "mode change with binary edit", setup: (d) => w(d, "a", bin(3)), change: (d) => { x(d, "a"); w(d, "a", bin(3, true)); } },
  { name: "mode change, empty file", setup: (d) => w(d, "a", e), change: (d) => x(d, "a") },
  // rename: text, binary, empty, each with mode, reorder, edit
  { name: "rename, text", setup: (d) => w(d, "a", t()), change: (d) => mv(d, "a", "b"), flags: MOVE },
  { name: "rename with mode", setup: (d) => w(d, "a", t()), change: (d) => { mv(d, "a", "b"); x(d, "b"); }, flags: MOVE },
  { name: "rename with reorder", setup: (d) => w(d, "a", lines(30)), change: (d) => { mv(d, "a", "b"); w(d, "b", reorder()); }, flags: MOVE },
  { name: "rename with reorder and mode", setup: (d) => w(d, "a", lines(30)), change: (d) => { mv(d, "a", "b"); w(d, "b", reorder()); x(d, "b"); }, flags: MOVE },
  { name: "rename with edit", setup: (d) => w(d, "a", t()), change: (d) => { mv(d, "a", "b"); w(d, "b", t2()); }, flags: MOVE },
  { name: "rename with edit and mode", setup: (d) => w(d, "a", t()), change: (d) => { mv(d, "a", "b"); w(d, "b", t2()); x(d, "b"); }, flags: MOVE },
  { name: "rename, binary", setup: (d) => w(d, "a", bin(3)), change: (d) => mv(d, "a", "b"), flags: MOVE },
  { name: "rename, binary with mode", setup: (d) => w(d, "a", bin(3)), change: (d) => { mv(d, "a", "b"); x(d, "b"); }, flags: MOVE },
  { name: "rename with binary edit", setup: (d) => w(d, "a", bin(3)), change: (d) => { mv(d, "a", "b"); w(d, "b", bin(3, true)); }, flags: MOVE },
  { name: "rename with binary edit and mode", setup: (d) => w(d, "a", bin(3)), change: (d) => { mv(d, "a", "b"); w(d, "b", bin(3, true)); x(d, "b"); }, flags: MOVE },
  { name: "rename, empty file", setup: (d) => w(d, "a", e), change: (d) => mv(d, "a", "b"), flags: MOVE },
  // copy: the same combinations
  { name: "copy, text", setup: (d) => w(d, "a", t()), change: (d) => cp(d, "a", "b"), flags: COPY },
  { name: "copy with mode", setup: (d) => w(d, "a", t()), change: (d) => { cp(d, "a", "b"); x(d, "b"); }, flags: COPY },
  { name: "copy with reorder", setup: (d) => w(d, "a", lines(30)), change: (d) => w(d, "b", reorder()), flags: COPY },
  { name: "copy with reorder and mode", setup: (d) => w(d, "a", lines(30)), change: (d) => { w(d, "b", reorder()); x(d, "b"); }, flags: COPY },
  { name: "copy with edit", setup: (d) => w(d, "a", t()), change: (d) => w(d, "b", t2()), flags: COPY },
  { name: "copy with edit and mode", setup: (d) => w(d, "a", t()), change: (d) => { w(d, "b", t2()); x(d, "b"); }, flags: COPY },
  { name: "copy, binary", setup: (d) => w(d, "a", bin(3)), change: (d) => cp(d, "a", "b"), flags: COPY },
  { name: "copy, binary with mode", setup: (d) => w(d, "a", bin(3)), change: (d) => { cp(d, "a", "b"); x(d, "b"); }, flags: COPY },
  { name: "copy with binary edit", setup: (d) => w(d, "a", bin(3)), change: (d) => w(d, "b", bin(3, true)), flags: COPY },
  { name: "copy with binary edit and mode", setup: (d) => w(d, "a", bin(3)), change: (d) => { w(d, "b", bin(3, true)); x(d, "b"); }, flags: COPY },
  // add and delete: text, binary, empty, executable
  { name: "add, text", setup: (d) => w(d, "k", "k\n"), change: (d) => w(d, "a", t()) },
  { name: "add, executable text", setup: (d) => w(d, "k", "k\n"), change: (d) => { w(d, "a", t()); x(d, "a"); } },
  { name: "delete, text", setup: (d) => w(d, "a", t()), change: (d) => rm(d, "a") },
  { name: "add, binary", setup: (d) => w(d, "k", "k\n"), change: (d) => w(d, "a", bin(3)) },
  { name: "delete, binary", setup: (d) => w(d, "a", bin(3)), change: (d) => rm(d, "a") },
  { name: "add, empty", setup: (d) => w(d, "k", "k\n"), change: (d) => w(d, "a", e) },
  { name: "add, empty executable", setup: (d) => w(d, "k", "k\n"), change: (d) => { w(d, "a", e); x(d, "a"); } },
  { name: "delete, empty", setup: (d) => w(d, "a", e), change: (d) => rm(d, "a") },
  // symlink, submodule, type change
  { name: "add, symlink", setup: (d) => w(d, "k", "k\n"), change: (d) => symlinkSync("t", join(d, "a")) },
  { name: "delete, symlink", setup: (d) => symlinkSync("t", join(d, "a")), change: (d) => rm(d, "a") },
  { name: "symlink target change", setup: (d) => symlinkSync("t", join(d, "a")), change: (d) => { rm(d, "a"); symlinkSync("u", join(d, "a")); } },
  { name: "add, submodule", setup: (d) => w(d, "k", "k\n"), change: (d) => nested(d, "1") },
  { name: "submodule change", setup: (d) => nested(d, "1"), change: (d) => nested(d, "2") },
  { name: "delete, submodule", setup: (d) => nested(d, "1"), change: (d) => rmSync(join(d, "sub"), { recursive: true, force: true }) },
  { name: "type change, file to symlink", setup: (d) => w(d, "a", t()), change: (d) => { rm(d, "a"); symlinkSync("t", join(d, "a")); } },
  { name: "type change, symlink to file", setup: (d) => symlinkSync("t", join(d, "a")), change: (d) => { rm(d, "a"); w(d, "a", t()); } },
  { name: "type change, symlink to binary file", setup: (d) => symlinkSync("t", join(d, "a")), change: (d) => { rm(d, "a"); w(d, "a", bin(3)); } },
  { name: "type change, binary file to symlink", setup: (d) => w(d, "a", bin(3)), change: (d) => { rm(d, "a"); symlinkSync("t", join(d, "a")); } },
  // text edits, hunks, no newline, default options (abbreviated index), names git quotes
  { name: "edit, two hunks", setup: (d) => w(d, "a", lines(60)), change: (d) => w(d, "a", lines(60).replace("line 2\n", "x\n").replace("line 55\n", "y\n")) },
  { name: "edit, no newline at the end of the old file", setup: (d) => w(d, "a", "x\ny"), change: (d) => w(d, "a", "x\ny\n") },
  { name: "edit, no newline at the end of the new file", setup: (d) => w(d, "a", "x\ny\n"), change: (d) => w(d, "a", "x\ny") },
  { name: "edit, no newline at the end of both", setup: (d) => w(d, "a", "x\ny"), change: (d) => w(d, "a", "x\nz") },
  { name: "edit, binary, abbreviated ids", setup: (d) => w(d, "a", bin(3)), change: (d) => w(d, "a", bin(5)), flags: [] },
  { name: "edit, text, abbreviated ids", setup: (d) => w(d, "a", t()), change: (d) => w(d, "a", t2()), flags: [] },
  { name: "names git quotes", setup: (d) => w(d, "k", "k\n"), change: (d) => { w(d, "\u00e9 q.txt", "x\n"); w(d, "tab\there.txt", "x\n"); w(d, "x b/y.txt", "x\n"); } },
];

export type Position = "first" | "middle" | "last";
/** The case with a changed file before it, after it, or both: the row count hides a lost section only in the last position. */
export function inPosition(k: Kind, pos: Position): Kind {
  const before = pos !== "first";
  const after = pos !== "last";
  return {
    ...k,
    name: `${k.name} (${pos})`,
    setup: (d, g) => { if (before) w(d, "0first.txt", t()); if (after) w(d, "zzlast.txt", t()); k.setup(d, g); },
    change: (d, g) => { if (before) w(d, "0first.txt", t2()); if (after) w(d, "zzlast.txt", t2()); k.change(d, g); },
  };
}
