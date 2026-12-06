import { fileURLToPath } from "node:url";
import { ensureRunnerImage, hashDir } from "../workspace/index.ts";

/** Directory of the verify image definition (kit/images/verify), a guardrail path (spec 7.4). */
export const VERIFY_IMAGE_DIR = fileURLToPath(new URL("../../../kit/images/verify/", import.meta.url));

/** Tag `kiln-verify:<hash of the directory>`, built when missing. Reuses the build routine of the runner image. */
export async function ensureVerifyImage(opts: { bin?: string; labels?: Readonly<Record<string, string>>; tag?: string } = {}): Promise<string> {
  const tag = opts.tag ?? `kiln-verify:${await hashDir(VERIFY_IMAGE_DIR)}`;
  return await ensureRunnerImage({ dir: VERIFY_IMAGE_DIR, tag, bin: opts.bin, labels: opts.labels });
}
