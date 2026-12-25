import { createHash } from "node:crypto";

/** The id of version `version` of the task `id` (`wedding-invite#142`, `wedding-invite#142@v2`). Same rule as `taskIdOf` of intake. */
export function intakeTaskId(id: string, version: number): string {
  const base = id.replace(/@v\d+$/, "");
  return version > 1 ? `${base}@v${version}` : base;
}

/** The marker of a comment the engine posts once: `<!-- kiln:<kind> <hash> -->`. The hash keeps ids and keys out of the text. */
export function markerOf(kind: "note" | "deps" | "pr-close", ...parts: readonly string[]): string {
  return `<!-- kiln:${kind} ${createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24)} -->`;
}
