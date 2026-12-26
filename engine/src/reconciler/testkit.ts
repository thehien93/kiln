import { Store, listTasks } from "../store/index.ts";
import type { Task } from "../store/index.ts";
import { createGithubClient } from "../doctor/github.ts";
import { createPrClient } from "../pr/index.ts";
import { ENGINE, FakeGithub, REPO, TOKEN, sha } from "../pr/test-fixtures.ts";
import { DEFAULT_RISK_POLICY } from "../intake/index.ts";
import { manualClock, step, tempDb } from "../scheduler/testkit.ts";
import { T_TICKET_PHASE } from "./events.ts";
import type { TrackerTicket } from "../tracker/types.ts";
import type {
  BaseCommit, Finding, Quarantined, QuarantineStore, ReconcilerDeps, Signal, SlotsPort, TicketRead,
} from "./types.ts";

export { REPO, sha, FakeGithub, ENGINE };
export const PROJECT = "proj";

const PATHS: Readonly<Record<string, readonly [string, object?][]>> = {
  INTAKE: [],
  QUEUED: [["readiness-ok"]],
  PREPARING: [["readiness-ok"], ["claim", { depsSatisfied: true }]],
  RUNNING: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }]],
  VERIFYING: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"]],
  EVALUATING: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"]],
  PR_OPEN: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"]],
  AWAIT_HUMAN: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["needs-human"]],
  MERGE_QUEUED: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["needs-human"], ["review-allows"]],
  MERGED: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["needs-human"], ["review-allows"], ["merge-done"]],
  LEARNING: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["needs-human"], ["review-allows"], ["merge-done"], ["learning-start"]],
  DONE: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["needs-human"], ["review-allows"], ["merge-done"], ["learning-start"], ["reflect-finished"]],
  BLOCKED: [["readiness-ok"], ["claim", { depsSatisfied: true }], ["policy-violation"]],
};

export const ticket = (o: Partial<TrackerTicket> = {}): TrackerTicket => ({
  ref: "1", url: "https://github.com/acme/app/issues/1", title: "Fix the form", body: "Body.\n\n## Acceptance criteria\n- it saves\n",
  labels: [], open: true, stateReason: null, closedAt: null, updatedAt: "2026-01-01T00:00:00Z", ...o,
});

export const openRead = (o: Partial<TicketRead> = {}): TicketRead => ({ ticket: ticket(), closure: { open: true }, editTrusted: true, closeTrusted: true, ...o });

export class MemQuarantine implements QuarantineStore {
  rows: Quarantined[] = [];
  list(): readonly Quarantined[] { return this.rows.map((r) => ({ ...r })); }
  add(q: Quarantined): void { this.rows = [...this.rows.filter((r) => r.slotId !== q.slotId), q]; }
  markReported(slotId: string, at: string): void { this.rows = this.rows.map((r) => (r.slotId === slotId ? { ...r, reportedAt: at } : r)); }
  noteRetry(slotId: string, at: string): void { this.rows = this.rows.map((r) => (r.slotId === slotId ? { ...r, retriedAt: at } : r)); }
  remove(slotId: string): void { this.rows = this.rows.filter((r) => r.slotId !== slotId); }
  clear(slotId: string, at: string): void { this.rows = this.rows.map((r) => (r.slotId === slotId ? { ...r, clearedAt: at } : r)); }
}

export function rig(over: Partial<ReconcilerDeps> = {}, existingDb?: string) {
  const db = existingDb === undefined ? tempDb("reconciler") : { path: existingDb, cleanup: () => {} };
  const clock = manualClock();
  const store = Store.open(db.path, { clock: clock.now, ...(existingDb === undefined ? {} : { busyTimeoutMs: 30_000 }) });
  const github = new FakeGithub();
  const log: string[] = [];
  const state = {
    reads: new Map<string, TicketRead>(),
    readFails: undefined as Error | undefined,
    phaseFails: undefined as Error | undefined,
    /** A write that fails for one ticket only, by its reference. */
    phaseFailsFor: new Map<string, Error>(),
    /** Every write the tracker was asked for, the failed ones too. */
    phaseTries: [] as string[],
    finishReceipt: undefined as { ticket: string; at: string } | undefined,
    commentFails: undefined as Error | undefined,
    /** Markers GitHub already holds: the tracker side of commentOnce. */
    posted: new Set<string>(),
    commits: [] as BaseCommit[],
    complete: true,
    baseFails: undefined as Error | undefined,
    advanced: 0,
    deps: new Map<string, string[]>(),
    depsFail: undefined as Error | undefined,
    slots: [] as string[],
    holders: new Map<string, string>(),
    creating: new Set<string>(),
    poolFails: false,
    /** SHAs that are in the history of the base branch; undefined: every sha is. */
    history: undefined as Set<string> | undefined,
    historyFails: false,
    destroyFails: false,
    retryOk: true,
    notified: [] as Quarantined[],
    /** Replaces the answer of GitHub: throw for a network failure, or return a Response (500, 404, a full page). */
    fetchFault: undefined as ((url: string) => Response | undefined) | undefined,
  };
  const signals: Signal[] = [];
  const findings: Finding[] = [];
  const quarantine = new MemQuarantine();
  /** Behaves like the pool: the check and the mark are one synchronous step, a failed destroy is quarantined by the pool. */
  const port: SlotsPort = {
    held: () => {
      if (state.poolFails) throw new Error("pool unavailable");
      // A slot nobody lists as held belongs to a task the store no longer knows.
      const bad = new Set(quarantine.list().map((q) => q.slotId));
      return new Map([...state.slots.map((s) => [s, "ghost#9"] as const), ...state.holders].filter(([id]) => !bad.has(id)));
    },
    async removeIfIdle(id, isLive) {
      const holder = state.holders.get(id) ?? (state.slots.includes(id) ? "ghost#9" : undefined);
      if (holder === undefined) return "unknown";
      if (state.creating.has(id) || isLive(holder)) return "busy";
      state.holders.delete(id);
      log.push(`destroy ${id}`);
      if (state.destroyFails) {
        quarantine.add({ slotId: id, taskId: holder, leftover: ["network x"], error: "busy", at: clock.now().toISOString(), reportedAt: null, clearedAt: null, retriedAt: null });
        return "quarantined";
      }
      state.slots = state.slots.filter((x) => x !== id);
      return "removed";
    },
    async retryQuarantined(id) { log.push(`retry ${id}`); return state.retryOk; },
  };
  const deps: ReconcilerDeps = {
    store, clock: clock.now, project: PROJECT, limits: { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 }, redact: (t) => t, maxRuns: 10,
    prs: createPrClient({
      github: createGithubClient({ token: TOKEN, userAgent: "kiln-reconciler", fetch: async (url, init) => state.fetchFault?.(String(url)) ?? github.fetch(url, init) }),
      repo: REPO, engineLogins: [ENGINE], baseBranch: "main",
    }),
    risk: DEFAULT_RISK_POLICY,
    tickets: {
      async read(ref) {
        log.push(`ticket.read ${ref}`);
        if (state.readFails) throw state.readFails;
        const r = state.reads.get(ref);
        if (r === undefined) throw new Error("no such ticket");
        return r;
      },
      async commentOnce(ref, marker, text) {
        if (state.commentFails) throw state.commentFails;
        if (state.posted.has(marker)) return { posted: false };
        log.push(`ticket.comment ${ref}: ${text.slice(0, 30)}`);
        state.posted.add(marker);
        return { posted: true };
      },
    },
    phases: {
      async move(ref, to) {
        state.phaseTries.push(ref);
        if (state.phaseFails) throw state.phaseFails;
        if (state.phaseFailsFor.has(ref)) throw state.phaseFailsFor.get(ref)!;
        log.push(`ticket.phase ${ref} ${to}`);
      },
      async finish(ref) {
        state.phaseTries.push(ref);
        if (state.phaseFails) throw state.phaseFails;
        if (state.phaseFailsFor.has(ref)) throw state.phaseFailsFor.get(ref)!;
        log.push(`ticket.finish ${ref}`);
        return state.finishReceipt === undefined ? {} : { engineClosure: state.finishReceipt };
      },
    },
    dependsOn: (t) => { if (state.depsFail) throw state.depsFail; return state.deps.get(t.id) ?? []; },
    base: {
      async read() {
        if (state.baseFails) throw state.baseFails;
        return { commits: state.commits, complete: state.complete, advance: () => { state.advanced++; } };
      },
      async contains(sha) {
        if (state.historyFails) throw new Error("history unavailable");
        return state.history === undefined || state.history.has(sha);
      },
    },
    control: { async stop(id) { log.push(`stop ${id}`); } },
    slots: { pool: port, quarantine, notifyHuman: (q) => { state.notified.push(q); } },
    patchIds: { verified: () => undefined, ofMerge: async () => null },
    orphanGraceMs: 0,
    signal: (s) => { signals.push(s); },
    report: (f) => { findings.push(f); },
    ...over,
  };
  /** Creates a task and moves it through the state machine to `status`; `claimed` adds the claim event. */
  function task(id: string, status: keyof typeof PATHS, o: { claimed?: boolean; pr?: number } = {}): Task {
    store.createTask({ id, project: PROJECT, maxRuns: 10 });
    for (const [name, ctx] of PATHS[status] ?? []) step(store, id, name, ctx);
    if (o.claimed ?? (status !== "INTAKE" && status !== "QUEUED")) store.appendEvent({ taskId: id, type: "task.claimed", payload: { worker: "w", leaseUntil: "x" } });
    if (o.pr !== undefined) store.appendEvent({ taskId: id, type: "pr.opened", payload: { number: o.pr, url: "u", headSha: sha(1) } });
    return store.getTask(id) as Task;
  }
  /**
   * Everything a tick may change: states, counters and every event, to assert that a tick did nothing. The phase marker follows
   * the state of the task and no evidence, so it is not part of what these tests ask about; `phase-duty.test.ts` asks about it.
   */
  function snapshot(): string {
    const tasks = listTasks(store).map((t) => ({ ...t, updatedAt: "" }));
    const events = tasks.flatMap((t) => store.listEvents(t.id)).filter((e) => e.type !== T_TICKET_PHASE);
    return JSON.stringify({ tasks, events });
  }
  return { dbPath: db.path, store, clock, github, deps, state, signals, findings, quarantine, log, task, snapshot, cleanup: () => { store.close(); db.cleanup(); } };
}

export type Rig = ReturnType<typeof rig>;

/** A task that merged at `mergeSha` (the event of the frozen contract). */
export function merged(r: Rig, id: string, state: keyof typeof PATHS, mergeSha: string, builtOn: string[] = [], pr?: number): Task {
  const t = r.task(id, state, { claimed: true, ...(pr === undefined ? {} : { pr }) });
  r.store.appendEvent({ taskId: id, type: "task.merged", payload: { mergeSha, prHeadSha: sha(3), builtOn, by: "human" } });
  return t;
}
