/** The rule for guardrail-named symlinks lives in `guardrails/link-rule.ts`, so that the export and the import scan share it. */
export { MAX_DIR_SCAN, MAX_LINK_HOPS, classifyGuardedLink, linkClassifier } from "../guardrails/link-rule.ts";
export type { LinkVerdict } from "../guardrails/link-rule.ts";
