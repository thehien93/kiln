import { join } from "node:path";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { diffCheck } from "./diff-check.ts";
import type { DiffFact } from "./diff-check.ts";

/** The git test helper wants nested trees: turn "a/b.ts" keys into them. */
function nest(flat: Files): Files {
  const root: Files = {};
  for (const [path, value] of Object.entries(flat)) {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = (dir[part] ??= {}) as Files;
    dir[parts.at(-1) as string] = value;
  }
  return root;
}

export async function facts(before: Files, after: Files): Promise<DiffFact[]> {
  const dir = await tmp();
  try {
    const git = await initBare(join(dir, "e.git"));
    const base = await commitFiles(git, nest(before));
    const head = await commitFiles(git, nest(after), { parent: base });
    return (await diffCheck(git, base, head)).facts;
  } finally {
    await cleanup(dir);
  }
}

export const summary = (f: DiffFact[]): string[] => f.map((x) => `${x.kind} ${x.path}:${x.line}`);

