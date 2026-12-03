import { createHash } from "node:crypto";
import { ContractError, loadHandoff } from "../contract/index.ts";
import type { ContractIssue, DroppedPath, Handoff } from "../contract/index.ts";
import type { Dossier } from "./dossier.ts";
import { DossierError } from "./errors.ts";
import { appendJournal } from "./journal.ts";
import { runDirName } from "./names.ts";
import { listDir, readFileSafe, writeFileAtomic } from "./safe-fs.ts";

export const MAX_HANDOFF_BYTES = 256 * 1024;
/** Raw text kept of a handoff that failed validation. The rest is dropped; its size and sha256 are recorded. */
export const MAX_INVALID_RAW_BYTES = 64 * 1024;
const MAX_INVALID_ISSUES = 20;
const MAX_ATTEMPTS = 1000;
const NAME = /^([0-9]{3,})-(plan|implement|evaluate|rebase)\.json$/;
const CLAIM = /^([0-9]{3,})\.claim$/;

export type StoredHandoff = {
  valid: true;
  /** What the SQLite index keeps (issue 03): number, run id, path (relative to the dossier) and checksum. */
  number: number;
  runId: string;
  path: string;
  checksum: string;
  handoff: Handoff;
  dropped: readonly DroppedPath[];
};
export type InvalidHandoff = {
  valid: false;
  runId: string;
  /** Evidence file holding the raw (truncated) text, relative to the dossier. Never under handoffs/. */
  evidencePath: string;
  checksum: string;
  issues: readonly ContractIssue[];
};
export type StoreHandoffOptions = {
  /** The run the output was requested from. The handoff's run_id must equal it. */
  runId: string;
  workspaceDir?: string;
  /** Test hook passed to the atomic write. */
  onStage?: Parameters<typeof writeFileAtomic>[3]["onStage"];
};

const sha256 = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const pad = (n: number): string => String(n).padStart(3, "0");

export function listHandoffNumbers(d: Dossier): { number: number; name: string; stage: string }[] {
  const out: { number: number; name: string; stage: string }[] = [];
  for (const e of listDir(d.root, ["handoffs"])) {
    const m = NAME.exec(e.name);
    if (m === null || !e.isFile()) continue;
    out.push({ number: Number(m[1]), name: e.name, stage: m[2]! });
  }
  return out.sort((a, b) => a.number - b.number);
}

/** Highest number in use, counting claim files too: a crash between claim and write leaves a gap, never a reuse. */
function highestNumber(d: Dossier): number {
  let max = 0;
  for (const e of listDir(d.root, ["handoffs"])) {
    const m = NAME.exec(e.name) ?? CLAIM.exec(e.name);
    if (m !== null && e.isFile()) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * Validate agent (or engine, for a crash handoff) output and store it as the next numbered handoff. A new
 * number is claimed by an exclusive create, so two writers, in one process or two, never share a number and
 * an existing handoff is never overwritten (H4). Output that fails the contract is not a handoff: it goes to
 * evidence as a marked, size-limited record and the result says `valid: false`.
 */
export function storeHandoff(d: Dossier, input: string | Uint8Array, options: StoreHandoffOptions): StoredHandoff | InvalidHandoff {
  const runDir = runDirName(options.runId);
  let loaded;
  try {
    loaded = loadHandoff(input, {
      expectedTaskId: d.taskId,
      expectedRunId: options.runId,
      ...(options.workspaceDir !== undefined ? { workspaceDir: options.workspaceDir } : {}),
      maxBytes: MAX_HANDOFF_BYTES,
    });
  } catch (err) {
    if (err instanceof ContractError) return storeInvalid(d, input, options.runId, runDir, err);
    throw err;
  }
  const bytes = new TextEncoder().encode(`${JSON.stringify(loaded.handoff, null, 2)}\n`);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const number = highestNumber(d) + 1;
    const path = `handoffs/${pad(number)}-${loaded.handoff.stage}.json`;
    try {
      // The claim has no stage in its name, so two writers of different stages cannot both win a number.
      writeFileAtomic(d.root, ["handoffs", `${pad(number)}.claim`], new Uint8Array(), { mode: "create" });
      writeFileAtomic(d.root, ["handoffs", `${pad(number)}-${loaded.handoff.stage}.json`], bytes, {
        mode: "create",
        ...(options.onStage !== undefined ? { onStage: options.onStage } : {}),
      });
    } catch (err) {
      if (err instanceof DossierError && err.code === "exists") continue;
      throw err;
    }
    appendJournal(d, loaded.handoff, number);
    return { valid: true, number, runId: options.runId, path, checksum: sha256(bytes), handoff: loaded.handoff, dropped: loaded.dropped };
  }
  throw new DossierError("io", "could not claim a handoff number");
}

function storeInvalid(d: Dossier, input: string | Uint8Array, runId: string, runDir: string, err: ContractError): InvalidHandoff {
  const raw = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const kept = raw.subarray(0, MAX_INVALID_RAW_BYTES);
  const issues = err.issues.slice(0, MAX_INVALID_ISSUES);
  const bytes = new TextEncoder().encode(
    `${JSON.stringify(
      {
        kiln_invalid_handoff: true,
        task_id: d.taskId,
        run_id: runId,
        reason: { code: err.code, issues },
        raw_bytes: raw.length,
        raw_sha256: sha256(raw),
        truncated: kept.length < raw.length,
        raw_text: kept.toString("utf8"),
      },
      null,
      2,
    )}\n`,
  );
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const name = `invalid-handoff-${pad(n)}.json`;
    try {
      writeFileAtomic(d.root, ["evidence", runDir, name], bytes, { mode: "create" });
    } catch (e) {
      if (e instanceof DossierError && e.code === "exists") continue;
      throw e;
    }
    return { valid: false, runId, evidencePath: `evidence/${runDir}/${name}`, checksum: sha256(bytes), issues };
  }
  throw new DossierError("io", "too many invalid handoffs for one run");
}

/** Read a stored handoff again, validating it: a file edited into an invalid shape is `corrupt`. */
export function readHandoff(d: Dossier, number: number): Handoff {
  const entry = listHandoffNumbers(d).find((h) => h.number === number);
  if (entry === undefined) throw new DossierError("missing", `handoff ${number}`);
  const buf = readFileSafe(d.root, ["handoffs", entry.name], MAX_HANDOFF_BYTES);
  if (buf === undefined) throw new DossierError("missing", `handoff ${number}`);
  try {
    return loadHandoff(buf, { expectedTaskId: d.taskId, maxBytes: MAX_HANDOFF_BYTES }).handoff;
  } catch (err) {
    if (err instanceof ContractError) throw new DossierError("corrupt", `handoff ${number}: ${err.message}`, { cause: err });
    throw err;
  }
}

export function readAllHandoffs(d: Dossier): { number: number; handoff: Handoff }[] {
  return listHandoffNumbers(d).map((h) => ({ number: h.number, handoff: readHandoff(d, h.number) }));
}

/** Add journal lines for any stored handoff whose lines are missing (crash between the two writes). */
export function healJournal(d: Dossier): number {
  let healed = 0;
  for (const { number, handoff } of readAllHandoffs(d)) {
    if (appendJournal(d, handoff, number)) healed++;
  }
  return healed;
}
