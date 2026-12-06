import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { docker, runDocker } from "./docker-cli.ts";
import { ImageBuildError } from "./errors.ts";

/** Directory of the image definition (kit/images/runner), which is a guardrail path (spec 7.4). */
export const RUNNER_IMAGE_DIR = fileURLToPath(new URL("../../../kit/images/runner/", import.meta.url));

export interface EnsureImageOptions {
  bin?: string;
  /** Extra labels on the image, for example kiln.test=<id> in tests. */
  labels?: Readonly<Record<string, string>>;
  /** Override the tag, default kiln-runner:<hash of the image directory>. */
  tag?: string;
  dir?: string;
}

export async function hashDir(dir: string): Promise<string> {
  const h = createHash("sha256");
  for (const name of (await readdir(dir)).sort()) {
    h.update(name).update("\0").update(await readFile(join(dir, name))).update("\0");
  }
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
  const inspect = await runDocker(["image", "inspect", "--format", "{{.Id}}", tag], { bin: opts.bin });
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
