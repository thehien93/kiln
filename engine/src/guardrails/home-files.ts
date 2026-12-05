import { readFile } from "node:fs/promises";
import { KIT_DIR } from "./kit.ts";

export type HomeFile = { path: string; content: string };

/** Worker skills shipped in the kit. */
export const WORKER_SKILLS: readonly string[] = Object.freeze(["execute", "plan"]);

/**
 * Files the engine writes into the runner container AFTER it starts, because HOME and CODEX_HOME are tmpfs
 * (a file baked into the image would be gone). Paths are relative to `$HOME` (claude) or `$CODEX_HOME` (codex).
 * Claude workers run with `--setting-sources user`, which loads `$HOME/.claude` and ignores the repo's, so
 * skills and settings go there. Codex runs with `--ignore-user-config`, which skips config.toml only:
 * `$CODEX_HOME/skills` still loads. The brief carries the skill text as well; these copies are the
 * kit's version, not a project override.
 */
export async function workerHomeFiles(runtime: "claude" | "codex", kitDir: string = KIT_DIR): Promise<HomeFile[]> {
  const dir = kitDir.replace(/\/+$/, "");
  const prefix = runtime === "claude" ? ".claude/skills" : "skills";
  const files: HomeFile[] = [];
  for (const name of WORKER_SKILLS) {
    files.push({ path: `${prefix}/${name}/SKILL.md`, content: await readFile(`${dir}/skills/${name}/SKILL.md`, "utf8") });
  }
  if (runtime === "claude") files.push({ path: ".claude/settings.json", content: await readFile(`${dir}/settings/claude-worker.json`, "utf8") });
  return files;
}
