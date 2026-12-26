/**
 * The one sentence `kiln doctor`, `kiln run` and `kiln start` give for a repo Kiln cannot run (issue #212). The images hold Node, pnpm/npm and make
 * only, and the grader merges `package.json` field by field, so the manifest of the project is the one at the root of the base branch.
 */
export const UNSUPPORTED_REPO =
  "the base branch has no package.json at its root: Kiln runs Node projects with pnpm or npm (a web app with a start command and a healthcheck, and a CI job) and cannot run Python, PHP, Ruby, command line tools or libraries yet (issue #212)";

/** Whether the tree has a regular file `package.json` at its root. A manifest only in a subfolder does not count: verify, setup and the grader read the root. */
export async function hasRootManifest(source: { read(path: string): Promise<unknown> }): Promise<boolean> {
  try {
    return (await source.read("package.json")) !== undefined;
  } catch (e) {
    // The source of a directory (the working copy of `doctor` and `start`) throws for a missing path, where the others answer undefined.
    const code = typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  }
}
