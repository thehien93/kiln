// Disposable verify container (spec 5.5, 7.4). Entry point: verifyHead.
//
// Known limits, accepted for week 1:
// - Docker local volumes cannot be size-limited portably, so the checkout volume is unbounded. The export is
//   capped (512 MiB), but an install or a verify run can fill the disk until its timeout. The evidence volume
//   is bounded (16 MiB tmpfs). A quota needs a storage driver or host setup outside this module.
// - `git archive` output is held in memory (runGit buffers stdout) and handed to `docker exec -i` as one
//   Buffer, so peak memory is about the export cap plus 64 MiB. Streaming would need streaming stdin in
//   execInContainer and a streaming git runner, both outside this issue.
// - A hostile head can make its own process exit 137 (kill -9 of itself). That is graded as a fail; only a
//   `kill` event from the docker API (docker kill or stop by someone else) is treated as infrastructure.
export { ExportRejectedError, VerifyError, VerifyInfraError, VerifyInputError } from "./errors.ts";
export { verifyHead } from "./run.ts";
export type { VerifyOptions, VerifyOutcome, VerifyReport, VerifyStage } from "./run.ts";
export { cleanupVerify } from "./docker-run.ts";
export { exportTree, ATTRIBUTES, EXPORT_LIMITS } from "./export.ts";
export type { Export, ExportOptions } from "./export.ts";
export { checkTar } from "./tar-check.ts";
export type { TarLimits, TarSummary } from "./tar-check.ts";
export { parseEvidence, MAX_EVIDENCE_BYTES } from "./evidence.ts";
export type { Evidence } from "./evidence.ts";
export { ensureVerifyImage, VERIFY_IMAGE_DIR } from "./image.ts";
export { commandArgv, normalizeWritablePaths } from "./input.ts";
