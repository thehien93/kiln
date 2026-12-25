import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/kit.ts";
import { dirTreeSource } from "../guardrails/tree-source.ts";
import { resolveGuardrailImports } from "./guardrail-resolve/resolve.ts";

export const TEMPLATES_DIR: string = join(KIT_DIR, "templates");
const MAX_FILES = 200;
const MAX_FILE_BYTES = 1024 * 1024;
const PROJECT_FILE = ".kiln/project.yaml";
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const REMOTE_RE = /^github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const ID_LINE = "id: replace-me";
const REPO_LINE = "repo: { path: ~/code/REPLACE-PROJECT, remote: github.com/REPLACE-OWNER/REPLACE-PROJECT, base_branch: main }";

export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallError";
  }
}

export type InstallOptions = {
  /** An existing directory: the product repo. */
  target: string;
  templates?: string;
  id?: string;
  /** `github.com/<owner>/<name>` */
  remote?: string;
  base?: string;
  hooks?: InstallHooks;
};

/**
 * `changed`: files for which the real path of the parent was not inside the target's real path when checked, before
 * or after the write (a directory was swapped for a symlink while install ran). Nothing is deleted: a file in
 * `changed` may exist outside the target and the person must look at it. The CLI exits 1 when it is not empty.
 */
export type InstallResult = { created: string[]; kept: string[]; changed: string[] };

/** Test seams: run at the points of the race window (`afterWrite`: after the file is closed, before the second check). Production code passes none. */
export type InstallHooks = { afterEnsureDir?: (rel: string) => Promise<void>; beforeOpen?: (rel: string) => Promise<void>; afterWrite?: (rel: string) => Promise<void> };

type Source = { rel: string; mode: number };

async function walk(root: string, rel: string, out: Source[]): Promise<void> {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const path = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) await walk(root, path, out);
    else if (e.isFile()) {
      const st = await lstat(join(root, path));
      if (st.size > MAX_FILE_BYTES) throw new InstallError(`template ${path} is over ${MAX_FILE_BYTES} bytes`);
      out.push({ rel: path, mode: st.mode & 0o777 });
    } else {
      throw new InstallError(`template ${path} is a symlink or special file`);
    }
    if (out.length > MAX_FILES) throw new InstallError(`more than ${MAX_FILES} template files`);
  }
}

/** Every directory on the way must be a real directory of the target: an existing symlink is never followed. */
async function ensureDir(target: string, rel: string): Promise<void> {
  let cur = target;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    try {
      await mkdir(cur);
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    }
    const st = await lstat(cur);
    if (!st.isDirectory()) throw new InstallError(`${rel} is not a plain directory in the target (a symlink or a file is in the way)`);
  }
}

function fill(text: string, o: InstallOptions): string {
  if (!text.includes(ID_LINE) || !text.includes(REPO_LINE)) throw new InstallError("the project.yaml template no longer has the lines install fills in");
  if (o.id !== undefined && !ID_RE.test(o.id)) throw new InstallError("id must be lowercase letters, digits and dashes (at most 41 characters)");
  if (o.remote !== undefined && !REMOTE_RE.test(o.remote)) throw new InstallError("remote must be github.com/<owner>/<name>");
  if (o.base !== undefined && (!BRANCH_RE.test(o.base) || o.base.includes(".."))) throw new InstallError("base is not a usable branch name");
  const remote = o.remote ?? "github.com/REPLACE-OWNER/REPLACE-PROJECT";
  const repo = `repo: { path: ${JSON.stringify(o.target)}, remote: ${remote}, base_branch: ${o.base ?? "main"} }`;
  return text.replace(ID_LINE, o.id === undefined ? ID_LINE : `id: ${o.id}`).replace(REPO_LINE, repo);
}

/** True when the real path of the file's parent is the expected directory inside the target's real path. */
async function parentInside(realTarget: string, rel: string): Promise<boolean> {
  const expected = join(realTarget, dirname(rel));
  try {
    return (await realpath(join(realTarget, dirname(rel)))) === expected;
  } catch {
    return false;
  }
}

/**
 * Copies `kit/templates` into the product repo. Nothing that exists is overwritten (`O_EXCL`: an existing file, or a
 * symlink in its place, is reported as kept and left as it is) and the executable bit of the templates
 * (scripts/verify) is kept. `.kiln/project.yaml` gets the id, the repo path and, when given, the remote and base branch.
 *
 * Symlinks: one that exists in the target is refused or kept, never followed. A directory swapped for a symlink
 * WHILE install runs is NOT prevented. The real path of the parent is checked just before the open (a swap before
 * that point stops the write) and again after the write. A swap that is still in place at the second check is
 * reported in `changed`. A swap made after the first check and undone before the second is NOT detected: the file
 * lands outside the target and nothing is reported. Nothing is deleted. `target` itself must be a real directory,
 * not a symlink; its real path is read once (parents of it may be symlinks, as /tmp is on macOS).
 */
export async function installKit(o: InstallOptions): Promise<InstallResult> {
  if (!isAbsolute(o.target)) throw new InstallError("target must be an absolute path");
  const st = await lstat(o.target);
  if (!st.isDirectory()) throw new InstallError("target is not a directory");
  const realTarget = await realpath(o.target);
  const templates = o.templates ?? TEMPLATES_DIR;
  const files: Source[] = [];
  await walk(templates, "", files);
  const result: InstallResult = { created: [], kept: [], changed: [] };
  const place = async (rel: string, mode: number, body: Buffer): Promise<void> => {
    const slash = rel.lastIndexOf("/");
    if (slash > 0) await ensureDir(realTarget, rel.slice(0, slash));
    await o.hooks?.afterEnsureDir?.(rel);
    if (!(await parentInside(realTarget, rel))) {
      result.changed.push(rel);
      return;
    }
    await o.hooks?.beforeOpen?.(rel);
    try {
      // O_NOFOLLOW is defence in depth: O_CREAT|O_EXCL already refuses a symlink in the last component.
      const h = await open(join(realTarget, rel), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      try {
        await h.writeFile(body);
      } finally {
        await h.close();
      }
      await o.hooks?.afterWrite?.(rel);
      (await parentInside(realTarget, rel) ? result.created : result.changed).push(rel);
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      result.kept.push(rel);
    }
  };
  for (const f of files.sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
    const raw = await readFile(join(templates, f.rel));
    await place(f.rel, f.mode, f.rel === PROJECT_FILE ? Buffer.from(fill(raw.toString("utf8"), o)) : raw);
  }
  await writeGuardrailPaths(realTarget, place);
  return result;
}

const GUARDRAIL_FILE = ".kiln/guardrail-paths";
const GUARDRAIL_HEADER = "# Guardrail paths of this project (spec 7.3), added to the kit list. Found by `kiln install`: files and folders that the grader config reads.\n# One glob per line. Only a person may remove a line.\n";

/** Resolves what the grader config reads in the files that now exist and writes the lines that the kit list does not cover. An existing file is never touched (O_EXCL: it is reported as kept); `kiln doctor` then reports what is missing. */
async function writeGuardrailPaths(root: string, place: (rel: string, mode: number, body: Buffer) => Promise<void>): Promise<void> {
  const r = await resolveGuardrailImports(dirTreeSource(root), await loadGuardrailPaths());
  if (r.lines.length > 0) await place(GUARDRAIL_FILE, 0o644, Buffer.from(`${GUARDRAIL_HEADER}${r.lines.join("\n")}\n`));
}
