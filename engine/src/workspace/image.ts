import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { docker, quickLimit, runDockerChecked } from "./docker-cli.ts";
import { ImageBuildError } from "./errors.ts";

/** Directory of the image definition (kit/images/runner), which is a guardrail path (spec 7.4). */
export const RUNNER_IMAGE_DIR = fileURLToPath(new URL("../../../kit/images/runner/", import.meta.url));

export interface EnsureImageOptions {
  bin?: string;
  /** Limit of the quick docker calls (default DOCKER_QUICK_MS); tests pass a short one. */
  quickMs?: number;
  /** Extra labels on the image, for example kiln.test=<id> in tests. */
  labels?: Readonly<Record<string, string>>;
  /** Override the tag, default kiln-runner:<hash of the image directory>. */
  tag?: string;
  dir?: string;
}

/**
 * A short hash of everything below `dir` that decides what an image is: for each file its relative path, its executable bit and its
 * content; each empty directory by its path. Every field is prefixed with its byte length, so no two different trees give the same
 * input (a file `a` holding "X\0b\0Y" is not a file `a` = "X" plus a file `b` = "Y"). Subdirectories count (the lockfile of an
 * image is in `npm/`). A symlink or any other kind of entry is refused: docker would follow or drop it, and the hash could not say which.
 */
export async function hashDir(dir: string): Promise<string> {
  const h = createHash("sha256");
  const field = (v: string | Buffer): void => {
    const b = typeof v === "string" ? Buffer.from(v) : v;
    h.update(`${b.length}:`).update(b);
  };
  const walk = async (rel: string): Promise<void> => {
    const entries = (await readdir(join(dir, rel), { withFileTypes: true })).sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    if (entries.length === 0 && rel !== "") {
      field("d");
      field(rel);
    }
    for (const e of entries) {
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) {
        field("f");
        field(path);
        field((await stat(join(dir, path))).mode & 0o111 ? "x" : "-");
        field(await readFile(join(dir, path)));
      } else throw new ImageBuildError(`the image directory has ${e.isSymbolicLink() ? "a symlink" : "an entry that is not a file or a directory"}: ${JSON.stringify(path.slice(0, 100))}`);
    }
  };
  await walk("");
  return h.digest("hex").slice(0, 12);
}

const building = new Map<string, Promise<string>>();

/**
 * Return the tag of the runner image, building it when it does not exist yet. The tag follows the
 * content of the image directory, so a changed Dockerfile or proxy builds a new image.
 */
export async function ensureRunnerImage(opts: EnsureImageOptions = {}): Promise<string> {
  const dir = opts.dir ?? RUNNER_IMAGE_DIR;
  const tag = opts.tag ?? `kiln-runner:${await hashDir(dir)}`;
  const pending = building.get(tag) ?? build(tag, dir, opts);
  building.set(tag, pending);
  try {
    return await pending;
  } catch (e) {
    building.delete(tag);
    throw e;
  }
}

async function build(tag: string, dir: string, opts: EnsureImageOptions): Promise<string> {
  const inspect = await runDockerChecked(["image", "inspect", "--format", "{{.Id}}", tag], { bin: opts.bin, timeoutMs: quickLimit(opts) });
  if (inspect.exitCode === 0) return tag;
  const args = ["build", "--tag", tag, "--label", "kiln.image=runner"];
  for (const [k, v] of Object.entries(opts.labels ?? {})) args.push("--label", `${k}=${v}`);
  args.push(dir);
  try {
    await docker(args, { bin: opts.bin, timeoutMs: 20 * 60_000, maxOutputBytes: 64 * 1024 * 1024 });
  } catch (e) {
    throw new ImageBuildError(`building ${tag} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return tag;
}
