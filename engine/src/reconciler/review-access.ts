import { EMPTY_SCAN, REVIEW_SCAN_EVENT, askOrder, scanReviews } from "../pr/index.ts";
import type { GhReview, OwnedPr, Pending, PrClient, ScanState } from "../pr/index.ts";
import { takenIds } from "../pr/review-events.ts";
import type { StoreEvent } from "../store/index.ts";
import type { TaskFacts } from "./facts.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

// Which reviews of a PR may be taken in: what the scan finds (pr/review-scan.ts), who of them has write access (spec 4.6), and how many
// permission requests a stranger can cost. Permission requests: asked only for the newest decisive review of a person that asks for changes and
// was not taken in; a "no" is remembered per review id for DENIED_MEMORY_MS; at most `share` per PR and MAX_ASKS_PER_TICK per tick.
// The wait of a person with write access that GitHub does not call a member (association NONE): the people asked before them are asked once
// each (the memory keeps them out for 6 h), so the wait is at most 2 x ceil(unasked older reviews / ceil(share / 2)) ticks, whatever arrives later.

export const MAX_ASKS_PER_PR = 8;
export const MAX_ASKS_PER_TICK = 20;
export const DENIED_MEMORY_MS = 6 * 3_600_000;
export const MAX_MEMORY = 2000;
const MAX_REFRESH = 8;

type Memory = { denied: Map<number, number>; ticks: number };
const memories = new WeakMap<PrClient, Memory>();
const memoryOf = (prs: PrClient): Memory => {
  const m = memories.get(prs) ?? { denied: new Map(), ticks: 0 };
  memories.set(prs, m);
  return m;
};
export const remember = <K>(m: Map<K, number>, k: K, at: number): void => {
  m.delete(k);
  m.set(k, at);
  while (m.size > MAX_MEMORY) m.delete(m.keys().next().value as K);
};

export type AskBudget = { left: number; share: number; newestFirst: boolean };
/** One per tick: the requests left over all PRs, each PR's fair share of them, and whether this tick asks the newest or the oldest review first. */
export function newAskBudget(d: ReconcilerDeps, waiting: number): AskBudget {
  const m = memoryOf(d.prs);
  m.ticks++;
  return { left: MAX_ASKS_PER_TICK, share: Math.max(1, Math.min(MAX_ASKS_PER_PR, Math.floor(MAX_ASKS_PER_TICK / Math.max(1, waiting)))), newestFirst: m.ticks % 2 === 0 };
}

/** The position belongs to one PR of the task: a second PR (the first was closed, a new one opened) starts at zero. */
function lastScan(events: readonly StoreEvent[], pr: number): ScanState {
  const p = events.filter((e) => e.type === REVIEW_SCAN_EVENT && typeof e.payload === "object" && e.payload !== null && (e.payload as { pr?: unknown }).pr === pr).at(-1)?.payload;
  if (typeof p !== "object" || p === null) return EMPTY_SCAN;
  const o = p as Record<string, unknown>;
  const ok = (x: unknown): x is Pending => typeof x === "object" && x !== null && typeof (x as Pending).id === "number" && typeof (x as Pending).login === "string" && typeof (x as Pending).association === "string";
  if (typeof o["g"] !== "number" || !Number.isSafeInteger(o["g"]) || o["g"] < 0 || !Array.isArray(o["pending"]) || !o["pending"].every(ok)) return EMPTY_SCAN;
  const submitted = (x: Pending): Pending => ({ id: x.id, login: x.login, association: x.association, submittedAt: typeof x.submittedAt === "string" ? x.submittedAt : null });
  return { g: o["g"], pending: o["pending"].slice(0, 100).map(submitted), lagged: o["lagged"] === true };
}

const sameScan = (a: ScanState, b: ScanState): boolean => a.g === b.g && a.lagged === b.lagged && a.pending.length === b.pending.length && a.pending.every((p, i) => p.id === b.pending[i]?.id);

/**
 * The requests for changes of this PR that were not taken in: found by the scan (a tick normally reads one page), the ones left behind on
 * earlier pages read again one by one (a review that was dismissed or edited since does not count: only a review that is a request for
 * changes NOW does). The scan state is written when it changed (never on a short list).
 */
export async function gatherRequests(d: ReconcilerDeps, owned: OwnedPr, taskId: string, facts: TaskFacts, write: (state: ScanState, pr: number) => void, report: TickReport): Promise<GhReview[]> {
  const prev = lastScan(facts.events, owned.number);
  const res = await scanReviews(prev, (p) => d.prs.reviewPage(owned, p), d.prs.engineLogins);
  const taken = takenIds(facts.events);
  const out = new Map<number, GhReview>(res.fresh.filter((r) => !taken.has(r.id)).map((r) => [r.id, r]));
  const gone = new Set<number>(taken);
  for (const p of res.pending.filter((x) => !taken.has(x.id) && !out.has(x.id)).slice(0, MAX_REFRESH)) {
    const now = await d.prs.review(owned, p.id);
    if (now !== undefined && now.state === "CHANGES_REQUESTED" && now.login === p.login) out.set(now.id, now);
    else gone.add(p.id);
  }
  const next: ScanState = { ...res.state, pending: res.state.pending.filter((p) => !gone.has(p.id)) };
  if (!sameScan(prev, next)) write(next, owned.number);
  if (res.backlog && !prev.lagged) emit(d, report, { taskId, phase: "review", code: "truncated", detail: "the reviews of this PR are more than a tick reads: the rest is read over the next ticks" });
  return [...out.values()];
}

/** Who of these has write access: not the ones remembered as "no", in the order of `askOrder`, at most the PR's share and what is left of the tick's budget. */
export async function writersOf(d: ReconcilerDeps, cands: readonly GhReview[], budget: AskBudget): Promise<{ writers: GhReview[]; failed: boolean }> {
  const memory = memoryOf(d.prs);
  const now = d.clock().getTime();
  const open = cands.filter((r) => { const no = memory.denied.get(r.id); return no === undefined || now - no >= DENIED_MEMORY_MS; });
  const writers: GhReview[] = [];
  let used = 0;
  let failed = false;
  for (const r of askOrder(open, { newestFirst: budget.newestFirst })) {
    if (used >= budget.share || budget.left <= 0) break;
    used++;
    budget.left--;
    try {
      if (await d.prs.canWrite(r.login ?? "")) writers.push(r);
      else remember(memory.denied, r.id, now);
    } catch { failed = true; }
  }
  return { writers: writers.sort((a, b) => a.id - b.id), failed };
}
