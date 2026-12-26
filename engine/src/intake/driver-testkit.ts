import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLimits } from "../contract/index.ts";
import type { ResolvedLimits } from "../contract/index.ts";
import { manualClock, tempDb } from "../scheduler/testkit.ts";
import { Store } from "../store/index.ts";
import type { CommentOnceReceipt, TicketClosure, TicketProvenance, TrackerAdapter, TrackerTicket, TransitionReceipt, TicketPhase, ListReadyResult, ListCommentsResult } from "../tracker/types.ts";
import { ModelCallError } from "./anthropic.ts";
import type { ModelAnswer, ReadinessModel } from "./anthropic.ts";
import { intakePass } from "./driver.ts";
import type { IntakePassDeps, IntakeSignal } from "./driver.ts";
import { GOOD_BODY, ticketOf } from "./test-fixtures.ts";
import { DEFAULT_RISK_POLICY } from "./types.ts";

export const CANARY = "canary-key-0123456789abcdef";
export const READY = JSON.stringify({ verdict: "ready", questions: [] });
export const ASK = (...q: string[]): string => JSON.stringify({ verdict: "needs-clarification", questions: q });

/** A tracker in memory. `fail` throws once for the named method; `hook` runs before each call (for races). */
export class FakeTracker implements TrackerAdapter {
  readonly kind = "fake";
  tickets = new Map<string, TrackerTicket>();
  author = new Map<string, string>();
  log: string[] = [];
  posted = new Set<string>();
  comments: string[] = [];
  failOnce = new Set<string>();
  hook: ((method: string) => void) | undefined;
  /** Milliseconds a call to these methods takes (so that a lock can be lost while the call is in flight). */
  delays = new Map<string, number>();
  private async wait(m: string): Promise<void> { const ms = this.delays.get(m); if (ms !== undefined) await new Promise((r) => setTimeout(r, ms)); }
  add(ref: string, over: Partial<TrackerTicket> = {}, by = "maint"): void {
    this.tickets.set(ref, ticketOf({ ref, url: `https://github.com/acme/site/issues/${ref}`, ...over }));
    this.author.set(ref, by);
  }
  private enter(m: string): void {
    this.log.push(m);
    this.hook?.(m);
    if (this.failOnce.delete(m)) throw new Error(`${m} failed`);
  }
  async listReady(): Promise<ListReadyResult> { this.enter("listReady"); return { tickets: [...this.tickets.values()].filter((t) => t.open), truncated: false }; }
  async get(ref: string): Promise<TrackerTicket> { this.enter(`get:${ref}`); await this.wait("get"); const t = this.tickets.get(ref); if (!t) throw new Error("no ticket"); return { ...t }; }
  async transition(ref: string, to: TicketPhase): Promise<TransitionReceipt> { this.enter(`transition:${ref}:${to}`); await this.wait("transition"); return { phase: to }; }
  async comment(ref: string): Promise<{ id: number; at: string }> { this.enter(`comment:${ref}`); return { id: 1, at: "2026-12-01T00:00:00Z" }; }
  async linkPr(): Promise<{ id: number; at: string }> { return { id: 1, at: "2026-12-01T00:00:00Z" }; }
  async closure(ref: string): Promise<TicketClosure> { this.enter(`closure:${ref}`); return { open: true }; }
  async provenance(ref: string): Promise<TicketProvenance> {
    this.enter(`provenance:${ref}`);
    return { changes: [{ at: "2026-12-01T10:00:00Z", by: { login: this.author.get(ref) ?? "maint", person: true } }], approvals: [null] };
  }
  async canWrite(login: string): Promise<boolean> { return login === "maint"; }
  async listComments(): Promise<ListCommentsResult> { return { comments: [], truncated: false }; }
  async serverTime(): Promise<string> {
    return new Date().toISOString();
  }

  async commentOnce(ref: string, marker: string, text: string): Promise<CommentOnceReceipt> {
    this.enter(`commentOnce:${ref}`);
    const posted = !this.posted.has(`${ref}|${marker}`);
    if (posted) { this.posted.add(`${ref}|${marker}`); this.comments.push(text); }
    await this.wait("commentOnce");
    return { id: 1, at: "2026-12-01T00:00:00Z", posted };
  }
  count(prefix: string): number { return this.log.filter((l) => l.startsWith(prefix)).length; }
}

/** A model that logs every request and answers from a script (the last answer repeats). */
export function scriptedModel(answers: (string | Error | ModelAnswer)[], upper = 0.5): ReadinessModel & { log: { system: string; prompt: string; grant: unknown }[]; delayMs: number; onCall?: () => Promise<void> } {
  const log: { system: string; prompt: string; grant: unknown }[] = [];
  const m: ReadinessModel & { log: typeof log; delayMs: number; onCall?: () => Promise<void> } = {
    log, delayMs: 0,
    upperBoundUsd: () => upper,
    async call(req: { system: string; prompt: string }, grant: unknown): Promise<ModelAnswer> {
      log.push({ ...req, grant });
      if (m.onCall !== undefined) await m.onCall();
      if (m.delayMs > 0) await new Promise((r) => setTimeout(r, m.delayMs));
      const a = answers[Math.min(log.length - 1, answers.length - 1)]!;
      if (a instanceof Error) throw a;
      return typeof a === "string" ? { text: a } : a;
    },
  };
  return m;
}
export const usage = (text: string, inputTokens = 1000, outputTokens = 100): ModelAnswer => ({ text, usage: { inputTokens, outputTokens } });
export const httpError = (status: number): ModelCallError => new ModelCallError("http", status);

export function rig(over: Partial<IntakePassDeps> = {}, limits: Partial<ResolvedLimits> = {}, dbPath?: string, homeDir?: string, lockTtlMs?: number) {
  const db = dbPath === undefined ? tempDb("intake-driver") : { path: dbPath, dir: "", cleanup: () => undefined };
  const home = homeDir ?? mkdtempSync(join(tmpdir(), "kiln-intake-home-"));
  const clock = manualClock();
  const store = Store.open(db.path, { clock: clock.now, busyTimeoutMs: 20_000, ...(lockTtlMs === undefined ? {} : { lockTtlMs }) });
  const tracker = new FakeTracker();
  const model = scriptedModel([READY]);
  const signals: IntakeSignal[] = [];
  const deps: IntakePassDeps = {
    store, tracker, home, project: "site", limits: { ...resolveLimits({}), ...limits }, policy: DEFAULT_RISK_POLICY,
    model, modelName: "claude-test-1", clock: clock.now, secrets: [CANARY], activeSwitch: () => undefined, signal: (s) => signals.push(s), ...over,
  };
  return { db, home, clock, store, tracker, model, signals, deps, pass: () => intakePass(deps) };
}

export { GOOD_BODY };
