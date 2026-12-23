import { fileURLToPath } from "node:url";
import { ensureRunnerImage, hashDir } from "../workspace/index.ts";

/** Directory of the eval image definition (kit/images/eval), a guardrail path (spec 7.4). */
export const EVAL_IMAGE_DIR = fileURLToPath(new URL("../../../kit/images/eval/", import.meta.url));

/** Tag `kiln-eval:<hash of the directory>`, built when missing. Reuses the build routine of the runner image. */
export async function ensureEvalImage(opts: { bin?: string; labels?: Readonly<Record<string, string>>; tag?: string } = {}): Promise<string> {
  const tag = opts.tag ?? `kiln-eval:${await hashDir(EVAL_IMAGE_DIR)}`;
  return await ensureRunnerImage({ dir: EVAL_IMAGE_DIR, tag, bin: opts.bin, labels: opts.labels });
}
