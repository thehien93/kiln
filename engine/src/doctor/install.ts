import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { KIT_DIR } from "../guardrails/kit.ts";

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
};

export type InstallResult = { created: string[]; kept: string[] };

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

/**
 * Copies `kit/templates` into the product repo. Nothing that exists is overwritten (`wx`: an existing file, or a
 * symlink in its place, is reported as kept and left as it is), no symlink of the target is followed, and the
 * executable bit of the templates (scripts/verify) is kept. `.kiln/project.yaml` gets the id, the repo path and,
 * when given, the remote and base branch.
 */
export async function installKit(o: InstallOptions): Promise<InstallResult> {
  if (!isAbsolute(o.target)) throw new InstallError("target must be an absolute path");
  const st = await lstat(o.target);
  if (!st.isDirectory()) throw new InstallError("target is not a directory");
  const templates = o.templates ?? TEMPLATES_DIR;
  const files: Source[] = [];
  await walk(templates, "", files);
  const result: InstallResult = { created: [], kept: [] };
  for (const f of files.sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
    const raw = await readFile(join(templates, f.rel));
    const body = f.rel === PROJECT_FILE ? Buffer.from(fill(raw.toString("utf8"), o)) : raw;
    const slash = f.rel.lastIndexOf("/");
    if (slash > 0) await ensureDir(o.target, f.rel.slice(0, slash));
    try {
      const h = await open(join(o.target, f.rel), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, f.mode);
      try {
        await h.writeFile(body);
      } finally {
        await h.close();
      }
      result.created.push(f.rel);
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
      result.kept.push(f.rel);
    }
  }
  return result;
}
