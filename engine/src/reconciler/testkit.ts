import { Store, listTasks } from "../store/index.ts";
import type { Task } from "../store/index.ts";
import { createGithubClient } from "../doctor/github.ts";
import { createPrClient } from "../pr/index.ts";
import { ENGINE, FakeGithub, REPO, TOKEN, sha } from "../pr/test-fixtures.ts";
import { DEFAULT_RISK_POLICY } from "../intake/index.ts";
import { manualClock, step, tempDb } from "../scheduler/testkit.ts";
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

export function rig(over: Partial<ReconcilerDeps> = {}) {
  const db = tempDb("reconciler");
  const clock = manualClock();
  const store = Store.open(db.path, { clock: clock.now });
  const github = new FakeGithub();
  const log: string[] = [];
  const state = {
    reads: new Map<string, TicketRead>(),
    readFails: undefined as Error | undefined,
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
    unattributed: 0,
    destroyFails: false,
    retryOk: true,
    notified: [] as Quarantined[],
    listFails: false,
    /** Replaces the answer of GitHub: throw for a network failure, or return a Response (500, 404, a full page). */
    fetchFault: undefined as ((url: string) => Response | undefined) | undefined,
  };
  const signals: Signal[] = [];
  const findings: Finding[] = [];
  const quarantine = new MemQuarantine();
  const port: SlotsPort = {
    async list() { log.push("slots.list"); if (state.listFails) throw new Error("docker down"); return state.slots; },
    async holders() { return { bySlot: state.holders, unattributed: state.unattributed }; },
    async destroy(id) {
      log.push(`destroy ${id}`);
      if (state.destroyFails) return { ok: false, error: "busy", leftover: ["network x"] };
      state.slots = state.slots.filter((s) => s !== id);
      return { ok: true };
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
    dependsOn: (t) => { if (state.depsFail) throw state.depsFail; return state.deps.get(t.id) ?? []; },
    base: {
      async read() {
        if (state.baseFails) throw state.baseFails;
        return { commits: state.commits, complete: state.complete, advance: () => { state.advanced++; } };
      },
    },
    control: { async stop(id) { log.push(`stop ${id}`); } },
    slots: { guard: async (fn) => fn(), port, quarantine, notifyHuman: (q) => { state.notified.push(q); } },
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
  /** Everything a tick may change: states, counters and every event, to assert that a tick did nothing. */
  function snapshot(): string {
    const tasks = listTasks(store).map((t) => ({ ...t, updatedAt: "" }));
    const events = tasks.flatMap((t) => store.listEvents(t.id));
    return JSON.stringify({ tasks, events });
  }
  return { store, clock, github, deps, state, signals, findings, quarantine, log, task, snapshot, cleanup: () => { store.close(); db.cleanup(); } };
}

export type Rig = ReturnType<typeof rig>;

/** A task that merged at `mergeSha` (the event of the frozen contract). */
export function merged(r: Rig, id: string, state: keyof typeof PATHS, mergeSha: string, builtOn: string[] = [], pr?: number): Task {
  const t = r.task(id, state, { claimed: true, ...(pr === undefined ? {} : { pr }) });
  r.store.appendEvent({ taskId: id, type: "task.merged", payload: { mergeSha, prHeadSha: sha(3), builtOn, by: "human" } });
  return t;
}
