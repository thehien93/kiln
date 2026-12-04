import { createHash } from "node:crypto";
import { ContractError, loadHandoff } from "../contract/index.ts";
import type { ContractIssue, DroppedPath, Handoff } from "../contract/index.ts";
import type { Dossier } from "./dossier.ts";
import { DossierError } from "./errors.ts";
import { appendJournal } from "./journal.ts";
import { INVALID_HANDOFF_PREFIX, runDirName } from "./names.ts";
import { listDir, readFileSafe, writeFileAtomic } from "./safe-fs.ts";

export const MAX_HANDOFF_BYTES = 256 * 1024;
/** Raw text kept of a handoff that failed validation. The rest is dropped; its size and sha256 are recorded. */
export const MAX_INVALID_RAW_BYTES = 64 * 1024;
const MAX_INVALID_ISSUES = 20;
const MAX_ATTEMPTS = 1000;
/** Invalid-handoff records kept per run. Later ones are reported but not stored. */
export const MAX_INVALID_PER_RUN = 10;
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
  /** Evidence file holding the raw (truncated) text, relative to the dossier. Never under handoffs/.
   *  null when the run already has MAX_INVALID_PER_RUN records: the issues are still returned. */
  evidencePath: string | null;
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

type Scan = { handoffs: { number: number; name: string; stage: string }[]; highest: number };

/**
 * Everything in handoffs/ must be a stored handoff or a number claim. A foreign file, a directory or a
 * symlink there means someone else wrote into the dossier: that is `corrupt`, not something to skip.
 */
function scanHandoffs(d: Dossier): Scan {
  const handoffs: Scan["handoffs"] = [];
  let highest = 0;
  for (const e of listDir(d.root, ["handoffs"])) {
    const h = NAME.exec(e.name);
    const c = CLAIM.exec(e.name);
    const m = h ?? c;
    if (m === null || !e.isFile()) {
      const kind = e.isSymbolicLink() ? "symlink" : e.isDirectory() ? "directory" : "entry";
      throw new DossierError("corrupt", `handoffs/ holds an unexpected ${kind}: ${JSON.stringify(e.name.slice(0, 80))}`);
    }
    highest = Math.max(highest, Number(m[1]));
    if (h !== null) handoffs.push({ number: Number(h[1]), name: e.name, stage: h[2]! });
  }
  return { handoffs: handoffs.sort((a, b) => a.number - b.number), highest };
}

export function listHandoffNumbers(d: Dossier): Scan["handoffs"] {
  return scanHandoffs(d).handoffs;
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
    const number = scanHandoffs(d).highest + 1;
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
  const stored = listDir(d.root, ["evidence", runDir]).filter((e) => e.name.startsWith(INVALID_HANDOFF_PREFIX)).length;
  if (stored >= MAX_INVALID_PER_RUN) return { valid: false, runId, evidencePath: null, checksum: sha256(bytes), issues };
  for (let n = 1; n <= MAX_INVALID_PER_RUN; n++) {
    const name = `${INVALID_HANDOFF_PREFIX}${pad(n)}.json`;
    try {
      writeFileAtomic(d.root, ["evidence", runDir, name], bytes, { mode: "create" });
    } catch (e) {
      if (e instanceof DossierError && e.code === "exists") continue;
      throw e;
    }
    return { valid: false, runId, evidencePath: `evidence/${runDir}/${name}`, checksum: sha256(bytes), issues };
  }
  return { valid: false, runId, evidencePath: null, checksum: sha256(bytes), issues };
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
