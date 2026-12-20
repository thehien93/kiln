import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Handoff, VerifyResult } from "../contract/index.ts";
import { readAllHandoffs, listHandoffNumbers, readJournal, storeHandoff } from "../dossier/index.ts";
import type { Dossier } from "../dossier/index.ts";
import { runGit } from "../git/index.ts";
import type { Store } from "../store/index.ts";
import { CheckpointError } from "./errors.ts";
import type { Assignment } from "./assignment.ts";

export const AGENT_EVENT = "agent.event";
const JOURNAL_LINES = 20;
const MAX_NOTE = 8 * 1024;
const MAX_FILES = 100;
const EVENT_LINES = 50;

export interface CrashFacts {
  taskId: string;
  assignment: Assignment;
  reason: string;
  /** `git diff --stat` of the checkpoint against its parent (see diffStat). */
  diffStat: string;
  changed: readonly string[];
  /** Last 20 journal lines, as text. */
  journal: string;
  verify: VerifyResult | null;
  eventTail: string;
  /** H8a: instruction files that were put back or removed. */
  restores: readonly { path: string; action: string; reason?: string }[];
  /** Masks the model key. Applied to every text here before it is cut: the agent can write all of them. */
  redact: (text: string) => string;
}

const cap = (s: string, n = MAX_NOTE): string => (s.length > n ? `${s.slice(0, n)}\n[cut: ${s.length - n} more characters]` : s);

/** Like `cap`, but keeps the end: the last events say how the run ended. */
const capTail = (s: string, n = MAX_NOTE): string => (s.length > n ? `[cut: ${s.length - n} earlier characters]\n${s.slice(-n)}` : s);

function verifyLine(v: VerifyResult | null): string {
  if (v === null) return "last verify: none";
  return `last verify: ${v.passed ? "passed" : "failed"} (${v.tiers.map((t) => `${t.tier} ${t.status}`).join(", ")})`;
}

/** The crash handoff of spec 5.5: status partial, the reason, what changed, the journal, the last verify and the stream tail. */
export function buildCrashHandoff(f: CrashFacts): Handoff {
  const a = f.assignment;
  if (a.role !== "plan" && a.role !== "implement") throw new CheckpointError("UNSUPPORTED_ROLE", "a crash handoff is for plan and implement runs");
  const notes = [
    `git diff --stat since the last checkpoint:\n${cap(f.redact(f.diffStat)) || "(no changes)"}`,
    `journal (last ${JOURNAL_LINES} lines):\n${cap(f.redact(f.journal)) || "(empty)"}`,
    verifyLine(f.verify),
    `event stream tail:\n${capTail(f.redact(f.eventTail)) || "(none recorded)"}`,
  ];
  if (f.restores.length > 0) {
    notes.push(f.redact(`paths not kept (put back to the parent version or removed; reason in brackets): ${f.restores.map((r) => `${r.action} ${r.path}${r.reason ? ` [${r.reason}]` : ""}`).join("; ")}`).slice(0, MAX_NOTE));
  }
  return {
    task_id: f.taskId, run_id: a.runLabel, stage: a.role, attempt: Math.min(Math.max(a.attempt, 1), 100), agent: a.agent,
    status: "partial", summary: f.redact(`run bị ngắt: ${f.reason}`).slice(0, 500),
    completed_steps: [], next_steps: [], files_touched: f.changed.slice(0, MAX_FILES).map(f.redact), decisions: [], dead_ends: [], notes,
    open_questions: [], blocker: null, verify_ref: null, context_pointers: [],
  };
}

/** Diff stat of the checkpoint on the host, in engine.git: no external diff, no textconv, no colour. */
export async function diffStat(gitDir: string, parent: string, head: string): Promise<string> {
  const r = await runGit(["diff", "--stat=100", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", parent, head, "--"], { gitDir, maxOutputBytes: 256 * 1024 });
  return r.stdout.toString("utf8");
}

export function journalTail(d: Dossier): string {
  return readJournal(d).entries.slice(-JOURNAL_LINES).map((e) => JSON.stringify(e)).join("\n");
}

/** Last events of the run that the engine recorded as `agent.event` (the agent's stream-json or --json lines). Not cut here: the cut comes after the masking. */
export function eventTail(store: Pick<Store, "listEvents">, taskId: string, runId: number): string {
  return store.listEvents(taskId).filter((e) => e.runId === runId && e.type === AGENT_EVENT).slice(-EVENT_LINES)
    .map((e) => (typeof e.payload === "string" ? e.payload : JSON.stringify(e.payload))).join("\n");
}

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/**
 * Store the crash handoff through the dossier and index it in the store. A second call for the same run does
 * nothing new: a handoff of the run already in the dossier is kept (a valid handoff of the agent wins), and a
 * missing store index row is added (the engine can die between the two writes).
 */
export function storeCrashHandoff(
  store: Pick<Store, "recordHandoff" | "listHandoffs">, d: Dossier, handoff: Handoff, storeRunId: number,
): { number: number; created: boolean } {
  const have = readAllHandoffs(d).find((h) => h.handoff.run_id === handoff.run_id);
  let number: number;
  let created = false;
  if (have !== undefined) {
    number = have.number;
  } else {
    const stored = storeHandoff(d, `${JSON.stringify(handoff)}\n`, { runId: handoff.run_id });
    if (!stored.valid) throw new CheckpointError("HANDOFF_INVALID", `the crash handoff did not validate: ${stored.issues.map((i) => i.message).join("; ").slice(0, 300)}`);
    number = stored.number;
    created = true;
  }
  if (!store.listHandoffs(d.taskId).some((h) => h.number === number)) {
    const entry = listHandoffNumbers(d).find((h) => h.number === number);
    if (entry === undefined) throw new CheckpointError("HANDOFF_INVALID", "the stored handoff is not listed");
    const rel = `handoffs/${entry.name}`;
    store.recordHandoff({ taskId: d.taskId, number, runId: storeRunId, path: rel, checksum: sha256(readFileSync(join(d.root, rel))) });
  }
  return { number, created };
}
