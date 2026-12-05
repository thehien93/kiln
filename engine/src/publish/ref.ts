import { assertRefName } from "../git/index.ts";
import { PublishError } from "./errors.ts";

/**
 * The only refs the engine may push: `refs/heads/kiln/<name>`. Tags, the base
 * branch, `kiln-grade/*` and anything with a refspec character are refused.
 */
export function assertPushRef(ref: unknown): string {
  const name = assertRefName(ref, "push ref");
  if (!/^refs\/heads\/kiln\/[^/]/.test(name)) {
    throw new PublishError("REF_NOT_ALLOWED", "only refs/heads/kiln/* can be pushed");
  }
  return name;
}
