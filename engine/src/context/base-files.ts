import { GitError, hasCommit, readFileAt } from "../git/index.ts";
import { ContextError } from "./errors.ts";
import { safePointer } from "./sections.ts";

/** Reads one repo-relative file as it is at the base SHA. undefined when the file does not exist there. */
export type BaseReader = (path: string) => Promise<string | undefined>;

export const MAX_BASE_FILE_BYTES = 64 * 1024;

/**
 * A reader over the engine's own git dir at one commit: the working tree and the agent's branch are never
 * consulted (P10: an agent cannot change a skill or lesson at run N to steer run N+1). A file over `maxBytes` throws GitError OUTPUT_LIMIT. A missing commit throws
 * `base_unavailable`; a missing path is `undefined`; any other git failure propagates.
 */
export async function gitBaseReader(gitDir: string, baseSha: string, maxBytes = MAX_BASE_FILE_BYTES): Promise<BaseReader> {
  if (!(await hasCommit(gitDir, baseSha))) throw new ContextError("base_unavailable", `commit ${baseSha} is not in ${gitDir}`);
  return async (path) => {
    if (!safePointer(path)) throw new ContextError("invalid_input", `not a plain repo path: ${JSON.stringify(path)}`);
    try {
      const buf = await readFileAt(gitDir, baseSha, path, { maxBytes });
      return new TextDecoder("utf-8", { fatal: false }).decode(buf);
    } catch (e) {
      // `cat-file` exits non-zero for a path that is not a blob at that commit; the commit was checked above.
      if (e instanceof GitError && e.code === "GIT_FAILED") return undefined;
      throw e;
    }
  };
}

const SKILL_NAME = /^[a-z][a-z0-9-]*$/;

/** Project override first (`.kiln/skills/`), then the kit default (`kit/skills/`), both at base. */
export async function loadSkill(read: BaseReader, name: string): Promise<{ path: string; text: string }> {
  if (!SKILL_NAME.test(name)) throw new ContextError("invalid_input", `bad skill name ${JSON.stringify(name)}`);
  for (const path of [`.kiln/skills/${name}/SKILL.md`, `kit/skills/${name}/SKILL.md`]) {
    const text = await read(path);
    if (text !== undefined) return { path, text };
  }
  throw new ContextError("skill_missing", `skill ${name} exists neither in .kiln/skills nor in kit/skills at base`);
}

/** Lessons at `paths`, missing ones skipped, sorted by path so the order never depends on the caller. */
export async function loadLessons(read: BaseReader, paths: readonly string[]): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const path of [...new Set(paths)].sort()) {
    const text = await read(path);
    if (text !== undefined) out.push({ path, text });
  }
  return out;
}
