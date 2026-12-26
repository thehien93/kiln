import { UNSUPPORTED_REPO, hasRootManifest } from "../run/supported-repo.ts";
import type { Finding } from "./types.ts";

/** The base branch must be a Node project (issue #212): checked before anything that costs money. */
export async function checkNodeManifest(source: { read(path: string): Promise<unknown> }): Promise<Finding[]> {
  return (await hasRootManifest(source)) ? [] : [{ level: "error", code: "repo_unsupported", message: UNSUPPORTED_REPO }];
}
