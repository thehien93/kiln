import type { Store, Task } from "../store/index.ts";
import type { PrClient } from "../pr/index.ts";
import type { PrErrorCode } from "../pr/errors.ts";
import type { RefusalCode } from "../state/types.ts";
import type { Limits } from "../state/index.ts";
import type { RiskPolicy } from "../intake/index.ts";
import type { EngineClosure, TicketClosure, TrackerTicket } from "../tracker/types.ts";

/**
 * A ticket as the tick reads it. `editTrusted` and `closeTrusted` come from the tracker snapshot (#30, decided 21:00):
 * the reconciler never computes them. An untrusted edit or close gives a signal and one comment and stops nothing.
 */
export interface TicketRead {
  ticket: TrackerTicket;
  closure: TicketClosure;
  editTrusted: boolean;
  closeTrusted: boolean;
}

/** Any throw is "unknown": a failure, a timeout, a 404 or a partial answer never reads as "gone". */
export interface TicketsPort {
  read(ref: string): Promise<TicketRead>;
/**
   * Posts `text` unless a comment of the engine's own account already holds `marker`: it asks the tracker before it posts,
   * so a crash between the comment and the engine's own record repeats nothing. A throw is unknown, nothing is assumed.
   */
  commentOnce(ref: string, marker: string, text: string): Promise<{ posted: boolean }>;
}

/** What the engine writes to the ticket: its phase label, and the close at the merge. A throw is a failed write: the duty tries again next tick. */
export interface PhasesPort {
  move(ref: string, to: "claimed" | "review" | "blocked"): Promise<void>;
  /**
   * Takes the phase labels off and closes the ticket as completed unless it is closed already. `engineClosure` is set when the
   * ENGINE's own login closed it, by this call or by an earlier one whose record was lost (a death between the close and the record).
   */
  finish(ref: string): Promise<{ engineClosure?: EngineClosure }>;
}

export interface BaseCommit {
  sha: string;
  /** Untrusted. */
  message: string;
}

/**
 * Commits of the base branch since the caller's persisted cursor. `advance` moves the cursor; the tick calls it only
 * when `complete` is true and every commit was handled, never after a failed, truncated or capped read.
 */
export interface RevertSource {
  read(): Promise<{ commits: readonly BaseCommit[]; complete: boolean; advance: () => void | Promise<void> }>;
  /**
   * Whether `sha` is a commit in the history of the base branch (the mirror or the API). A sha that is not can never match
   * a merge, so a revert that names it is dropped at once. A throw means "cannot tell": the cursor stays and nothing is dropped.
   */
  contains(sha: string): Promise<boolean>;
}

/** What the run loop and the merge queue need to hear when a task leaves a state that runs. Idempotent. */
export interface RunControl {
  /** Stop the run of the task and set the abort flag of its merge lap. */
  stop(taskId: string): Promise<void>;
}

export type Signal =
  | { kind: "deps-unsatisfiable"; taskId: string; dep: string }
  | { kind: "ticket-edited-untrusted" | "ticket-closed-untrusted" | "ticket-edited-after-merge"; taskId: string }
  | { kind: "revert"; taskId: string; sha: string }
  | { kind: "revert-unmatched"; target: string }
  /** The list of pending reverts is full; a person runs `command` (kiln reverts, then kiln reverts clear). */
  | { kind: "revert-cap"; command: string }
  | { kind: "ac-mismatch"; taskId: string; sha: string };

/**
 * Every code a finding can carry: the errors of the PR client, the refusals of the table, and the words the duties say themselves. A closed list:
 * `findingKind` (finding-kind.ts) maps each one to the kind of its engine event, so a new code that is not mapped does not compile.
 */
export type FindingCode =
  | PrErrorCode | RefusalCode
  | "stale" | "error" | "pending-full" | "retry-failed" | "revert-target-not-in-history" | "truncated" | "unknown-evidence" | "unmatched-revert" | "waiting" | "tracker-down" | "tracker-up" | "ticket-refused" | "ticket-phase-before-upgrade";

export type Finding = {
  taskId: string | null;
  phase: string;
  /** `unknown-evidence`: a read failed, so nothing destructive was done. */
  code: FindingCode;
  detail: string;
};

export interface Quarantined {
  slotId: string;
  taskId: string | null;
  leftover: readonly string[];
  error: string;
  at: string;
  reportedAt: string | null;
  /** Set when a person cleared the cause. */
  clearedAt: string | null;
  retriedAt: string | null;
}

/** Storage of quarantined slots. It must survive a restart of the engine; the pool's memory does not count. */
export interface QuarantineStore {
  list(): readonly Quarantined[];
  add(q: Quarantined): void;
  markReported(slotId: string, at: string): void;
  noteRetry(slotId: string, at: string, error: string): void;
  remove(slotId: string): void;
}

/** What the duty needs from the project's slot pool (`workspace/pool.ts`; the managed pool of the scheduler also keeps the quarantine list in SQLite). */
export interface SlotsPort {
  /** slot id to the task that holds it or is creating it. */
  held(): ReadonlyMap<string, string>;
  /** One synchronous check-and-mark inside the pool, then the destroy; a failed destroy is quarantined and reported by the pool. */
  removeIfIdle(slotId: string, isLive: (taskId: string) => boolean): Promise<"removed" | "quarantined" | "busy" | "unknown">;
  retryQuarantined(slotId: string): Promise<boolean>;
}

export interface SlotDuty {
  pool: SlotsPort;
  quarantine: QuarantineStore;
  /** Tell a person. Called at least once per quarantined slot. */
  notifyHuman(q: Quarantined): void | Promise<void>;
}

export interface ReconcilerDeps {
  store: Store;
  clock: () => Date;
  project: string;
  limits: Limits;
  /** The redactor of the project's secrets: the state module needs it for every free text. */
  redact: (text: string) => string;
  /** max_runs of a new version. */
  maxRuns: number;
  prs: PrClient;
  tickets: TicketsPort;
  phases: PhasesPort;
  risk: RiskPolicy;
  /** The task ids this task depends on (from its task.yaml), without versions. */
  dependsOn: (task: Task) => readonly string[];
  base: RevertSource;
  control: RunControl;
  slots: SlotDuty;
  /** Spec 4.6: the patch-id of an engine merge is compared with the verified one; unknown counts as a mismatch. */
  patchIds: {
    /** The patch-id the accepted evaluation of this task covered, if any. */
    verified(task: Task): string | undefined;
    /** The patch-id of the merge commit as it is on the base branch; null when unknown. */
    ofMerge(mergeSha: string): Promise<string | null>;
  };
  /** A slot with no holder is destroyed only after it was seen without one for this long. Default 60000. */
  orphanGraceMs?: number;
  /** A revert that names a merge the store never recorded is reported once after this long. Default one day. */
  pendingRevertReportMs?: number;
  /** A reported pending revert is deleted this long after the report. Default 30 days. */
  pendingRevertKeepMs?: number;
  signal: (s: Signal) => void | Promise<void>;
  report: (f: Finding) => void;
}

export interface TickReport {
  applied: { taskId: string; event: string; to: string }[];
  skipped: { taskId: string; reason: string }[];
  findings: Finding[];
}
