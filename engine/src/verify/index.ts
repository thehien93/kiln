// Disposable verify container (spec 5.5, 7.4). Entry point: verifyHead.
//
// Known limits, accepted for week 1:
// - Docker local volumes cannot be size-limited portably, so the checkout volume is unbounded. The export is
//   capped (512 MiB), but an install or a verify run can fill the disk until its timeout. The evidence volume
//   is bounded (16 MiB tmpfs). A quota needs a storage driver or host setup outside this module.
// - `git archive` output is held in memory (runGit buffers stdout) and handed to `docker exec -i` as one
//   Buffer, so peak memory is about the export cap plus 64 MiB. Streaming would need streaming stdin in
//   execInContainer and a streaming git runner, both outside this issue.
// - Lock scope (L56): the lock behind the per-run database (workspace/db.ts) covers ONE engine process. The engine
//   keeps a single process per slot, and nothing in this module protects two processes grading in the same slot.
// - The integrity check lists at most 300000 entries and 64 MiB of listing outside dependency_paths; a head over
//   that fails. A nested `node_modules` must be named in dependency_paths to be skipped; one that is not is
//   listed, and any `tsconfig.json` or other guarded name in it fails the run (spec 7.4 step 3).
// - A helper that reads the head's tree (integrity, prepare) reads it entry by entry against its limits. A timeout or an
//   out-of-memory kill of such a helper is a fail of the head (its tree is the cause), never infrastructure: that would
//   give a hostile head free retries. A fault of docker or of the image (helper missing, start failed) stays infra.
// - pnpm hardlinks a `file:` directory dependency into node_modules, so the source package.json gets a second link and the
//   integrity check reports it (nlink, with its cause named). A `link:` or workspace dependency does not; a project that needs `file:` must change it.
//   Probed (file-dependency.docker.test.ts): `package-import-method=copy` and a store on another filesystem do not remove the link.
// - Every symlink of the graded tree outside writable_paths and dependency_paths keeps its exact target through the install and
//   the verify (integrity.ts, linkTargets), and a guarded link that ends at a directory seals it. What binds the rest of what lies
//   between a guarded name and its content: a real parent directory replaced by a link is a link the tree does not have; a
//   parent replaced by a file or a copy is a missing or compared file; case variants are guarded (the matcher is case-insensitive).
//   Known limits: files that no glob guards but that a guarded file reads (extends, imports) are what verify grades, and the
//   policy scan (guardrails/imports.ts) is what looks at them; the checkout is assumed case-sensitive (a Linux volume).
// - A failed install or rebuild is a `failed` result at that stage whatever broke it, a download that broke off included. The
//   engine never reads a log to call a failure infrastructure (L11/L38): a head could print that text. The way to not charge an
//   honest head for the network is the caller's base re-run at the same stage (spec 4.4, setup_infra_retries).
// - A guardrail file whose name has a comma, quote or newline cannot be bind-mounted: such a head is refused.
// - A hostile head can make its own process exit 137 (kill -9 of itself). That is graded as a fail; only a
//   `kill` event from the docker API (docker kill or stop by someone else) is treated as infrastructure.
export { ExportRejectedError, VERIFY_ERROR_CLASS, VerifyError, VerifyInfraError, VerifyInputError, classifyVerifyError } from "./errors.ts";
export { VERIFY_DEFAULT_MS, prepareHead, verifyHead } from "./run.ts";
export type { IntegrityFinding, PrepareOptions, PreparedHead, VerifyOptions, VerifyOutcome, VerifyReport, VerifyStage } from "./run.ts";
export { DOCKER_CALL_MS, cleanupVerify, runDatabaseName } from "./docker-run.ts";
export { exportTree, exportTreeObject, ATTRIBUTES, EXPORT_LIMITS } from "./export.ts";
export { planGraderFiles, isGuarded, MAX_GUARDED_FILES } from "./grader-files.ts";
export type { GraderFiles, GraderFilesInput } from "./grader-files.ts";
export { INTEGRITY_LIMITS, judgeListing, parseIntegrityOutput, runIntegrity } from "./integrity.ts";
export type { IntegrityPlan, IntegrityResult, Listed } from "./integrity.ts";
export { EXTRACT_MS, PACKAGE_MANAGERS, BASE_ENV, TMPFS, USER, execArgv, gradedMounts, guardMounts, rebuildArgv } from "./steps.ts";
export type { Export, ExportOptions } from "./export.ts";
export { checkTar } from "./tar-check.ts";
export { MAX_GUARD_MOUNT_BYTES, guardMountArgBytes, guardMountsBytes } from "./mount-budget.ts";
export { EXPORT_LISTING_BUDGET, LISTING_MAX_BYTES, listingBytes } from "./listing-budget.ts";
export type { TarLimits, TarSummary } from "./tar-check.ts";
export { parseEvidence, MAX_EVIDENCE_BYTES } from "./evidence.ts";
export type { Evidence } from "./evidence.ts";
export { ensureVerifyImage, VERIFY_IMAGE_DIR } from "./image.ts";
export { commandArgv, normalizeWritablePaths } from "./input.ts";
