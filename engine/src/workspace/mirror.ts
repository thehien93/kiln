import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { InvalidSpecError } from "./errors.ts";

/**
 * Check that `path` is a bare git repository and return its real path. Only files are read: git is
 * never run, so no hook, config or filter of the directory can execute on the host.
 */
export async function bareRepoDir(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new InvalidSpecError("mirrorPath must be absolute");
  const real = await realpath(path).catch(() => {
    throw new InvalidSpecError(`mirrorPath does not exist: ${path}`);
  });
  const notBare = (why: string): never => { throw new InvalidSpecError(`mirrorPath is not a bare git repository (${why}): ${path}`); };
  const isDir = async (p: string): Promise<boolean> => (await stat(p).catch(() => undefined))?.isDirectory() === true;
  if (!(await isDir(real))) notBare("not a directory");
  if (!(await isDir(join(real, "objects"))) || !(await isDir(join(real, "refs")))) notBare("objects/ or refs/ missing");
  const head = await readFile(join(real, "HEAD"), "utf8").catch(() => "");
  if (!/^(ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*$/.test(head)) notBare("HEAD is not a ref or an object id");
  const config = await readFile(join(real, "config"), "utf8").catch(() => "");
  if (!/^\s*bare\s*=\s*true\s*$/im.test(config)) notBare("config has no bare = true");
  return real;
}
