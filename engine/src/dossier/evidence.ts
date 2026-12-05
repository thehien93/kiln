import { createHash } from "node:crypto";
import { loadVerifyResult } from "../contract/index.ts";
import type { VerifyResult } from "../contract/index.ts";
import type { Dossier } from "./dossier.ts";
import { DossierError } from "./errors.ts";
import { INVALID_HANDOFF_PREFIX, checkEvidenceName, runDirName } from "./names.ts";
import { listDir, writeFileAtomic } from "./safe-fs.ts";

export const MAX_EVIDENCE_FILE_BYTES = 1024 * 1024;
/** With the file size limit this bounds the evidence of one run at 64 MiB. */
export const MAX_EVIDENCE_FILES_PER_RUN = 64;
export const MAX_BRIEF_BYTES = 256 * 1024;

export type StoredFile = { path: string; checksum: string; bytes: number };

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : data;
}

function put(d: Dossier, segments: string[], data: Uint8Array, limit: number): StoredFile {
  if (data.length > limit) throw new DossierError("too_large", `${segments.join("/")} is ${data.length} bytes, limit ${limit}`);
  writeFileAtomic(d.root, segments, data, { mode: "create" });
  return { path: segments.join("/"), checksum: createHash("sha256").update(data).digest("hex"), bytes: data.length };
}

/** Store one evidence file under `evidence/run-<run>/`. Never overwrites: a second write of a name is `exists`. */
export function storeEvidence(d: Dossier, runId: string, name: string, data: string | Uint8Array): StoredFile {
  const runDir = runDirName(runId);
  checkEvidenceName(name);
  // Invalid-handoff records have their own limit and never use up a slot here.
  if (listDir(d.root, ["evidence", runDir]).filter((e) => !e.name.startsWith(INVALID_HANDOFF_PREFIX)).length >= MAX_EVIDENCE_FILES_PER_RUN) {
    throw new DossierError("too_large", `run ${runId} already has ${MAX_EVIDENCE_FILES_PER_RUN} evidence files`);
  }
  return put(d, ["evidence", runDir, name], toBytes(data), MAX_EVIDENCE_FILE_BYTES);
}

/**
 * Validate a verify result (the caller got it from the grader container) and store it as
 * `evidence/run-<run>/verify.json`. The returned path is what a handoff's `verify_ref` can point to.
 */
export function storeVerifyResult(d: Dossier, runId: string, input: string | Uint8Array): { stored: StoredFile; result: VerifyResult } {
  const result = loadVerifyResult(input, { maxBytes: MAX_EVIDENCE_FILE_BYTES });
  return { stored: storeEvidence(d, runId, "verify.json", `${JSON.stringify(result, null, 2)}\n`), result };
}

/** Keep the brief sent to one run, `brief/run-<run>.md`, for debugging. A run has one brief: no overwrite. */
export function storeBrief(d: Dossier, runId: string, text: string): StoredFile {
  return put(d, ["brief", `${runDirName(runId)}.md`], toBytes(text), MAX_BRIEF_BYTES);
}
