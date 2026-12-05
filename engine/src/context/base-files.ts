import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { hasCommit, readFileAt, runGit } from "../git/index.ts";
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
    // ls-tree says whether the path is really there. Only "no entry" or "not a file" is undefined; every git
    // failure from here on propagates, so an override is never skipped because git hiccuped.
    const ls = await runGit(["ls-tree", "-z", baseSha, "--", path], { gitDir });
    const entry = ls.stdout.toString("utf8").split("\0")[0] ?? "";
    if (entry === "") return undefined;
    const mode = entry.split(" ", 1)[0];
    if (mode === "120000") throw new ContextError("invalid_input", `${path} is a symlink at base`);
    if (mode !== "100644" && mode !== "100755") return undefined;
    const buf = await readFileAt(gitDir, baseSha, path, { maxBytes });
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  };
}

const SKILL_NAME = /^[a-z][a-z0-9-]*$/;

export type LoadedSkill = {
  /** Display path: `.kiln/skills/<name>/SKILL.md` (product repo at base) or `kit/skills/<name>/SKILL.md` (Kiln's own kit). */
  path: string;
  text: string;
  source: "override" | "kit";
  /** SHA-256 of the UTF-8 text, for the run loop to record. */
  sha256: string;
};

/**
 * A reader over a directory outside any product repo (Kiln's own `kit/skills/`). Same size limit as the base
 * reader (over it throws `invalid_input`). A path that resolves outside the directory, by `..` or by a symlink,
 * is an error; a missing file is `undefined`.
 */
export function dirReader(root: string, maxBytes = MAX_BASE_FILE_BYTES): BaseReader {
  return async (path) => {
    if (!safePointer(path)) throw new ContextError("invalid_input", `not a plain path: ${JSON.stringify(path)}`);
    const realRoot = await realpath(root);
    let real: string;
    try {
      real = await realpath(join(realRoot, path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new ContextError("invalid_input", `${path} resolves outside ${root}`);
    const st = await stat(real);
    if (!st.isFile()) return undefined;
    if (st.size > maxBytes) throw new ContextError("invalid_input", `${path} is over ${maxBytes} bytes`);
    return new TextDecoder("utf-8", { fatal: false }).decode(await readFile(real));
  };
}

/**
 * The stage skill. The project override `.kiln/skills/<name>/SKILL.md` is read from the product repo at the base
 * SHA (`base`). The default `<name>/SKILL.md` comes from Kiln's own kit through `kit` (spec 10): a
 * `kit/skills/...` file inside a product repo is never looked at. A missing override falls back to the kit; an
 * override that exists but cannot be read or is too large makes `base` throw, and that error propagates instead
 * of silently using the default.
 */
export async function loadSkill(base: BaseReader, kit: BaseReader, name: string): Promise<LoadedSkill> {
  if (!SKILL_NAME.test(name)) throw new ContextError("invalid_input", `bad skill name ${JSON.stringify(name)}`);
  const overridePath = `.kiln/skills/${name}/SKILL.md`;
  const fromBase = await base(overridePath);
  if (fromBase !== undefined) return skill(overridePath, fromBase, "override");
  const fromKit = await kit(`${name}/SKILL.md`);
  if (fromKit !== undefined) return skill(`kit/skills/${name}/SKILL.md`, fromKit, "kit");
  throw new ContextError("skill_missing", `skill ${name} exists neither as a project override at base nor in the kit`);
}

function skill(path: string, text: string, source: LoadedSkill["source"]): LoadedSkill {
  return { path, text, source, sha256: createHash("sha256").update(text, "utf8").digest("hex") };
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
