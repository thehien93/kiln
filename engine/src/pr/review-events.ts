import { TRANSITION_EVENT_TYPE } from "../store/index.ts";
import type { StoreEvent } from "../store/index.ts";
import { REVIEW_DETAIL_PREFIX, REVIEW_TAKEN_EVENT } from "./reviews.ts";
import type { TakenBatch, TakenReview } from "./reviews.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function reviewOf(v: unknown): TakenReview | undefined {
  if (!isObj(v) || typeof v["id"] !== "number" || typeof v["login"] !== "string" || typeof v["body"] !== "string" || !Array.isArray(v["comments"])) return undefined;
  const comments: TakenReview["comments"] = [];
  for (const c of v["comments"]) {
    if (!isObj(c) || typeof c["path"] !== "string" || typeof c["text"] !== "string" || (c["line"] !== null && typeof c["line"] !== "number")) return undefined;
    comments.push({ path: c["path"], line: c["line"], text: c["text"] });
  }
  return { id: v["id"], login: v["login"], submittedAt: typeof v["submittedAt"] === "string" ? v["submittedAt"] : null, body: v["body"], comments };
}

/** The batch of one `review.taken` event, or undefined when its shape is not exactly ours (a stored list is read as untrusted too). */
export function batchOf(e: StoreEvent): TakenBatch | undefined {
  const p = e.payload;
  if (e.type !== REVIEW_TAKEN_EVENT || !isObj(p) || typeof p["key"] !== "string" || typeof p["headSha"] !== "string" || !Array.isArray(p["reviews"])) return undefined;
  const reviews = p["reviews"].map(reviewOf);
  return reviews.every((r): r is TakenReview => r !== undefined) ? { key: p["key"], headSha: p["headSha"], reviews } : undefined;
}

const changesRequested = (e: StoreEvent): string | undefined => {
  const p = e.payload;
  if (e.type !== TRANSITION_EVENT_TYPE || !isObj(p) || p["event"] !== "changes-requested" || typeof p["detail"] !== "string" || !p["detail"].startsWith(REVIEW_DETAIL_PREFIX)) return undefined;
  return p["detail"].slice(REVIEW_DETAIL_PREFIX.length);
};

/** A batch is taken in only when the move `changes-requested` that names it was committed after it. A batch without that move is not taken in: the next tick finishes it. */
export function takenBatches(events: readonly StoreEvent[]): { batch: TakenBatch; movedAt: number }[] {
  const moves = new Map<string, number>();
  for (const e of events) {
    const key = changesRequested(e);
    if (key !== undefined && !moves.has(key)) moves.set(key, e.seq);
  }
  const out: { batch: TakenBatch; movedAt: number }[] = [];
  for (const e of events) {
    const batch = batchOf(e);
    const at = batch === undefined ? undefined : moves.get(batch.key);
    if (batch !== undefined && at !== undefined && at > e.seq) out.push({ batch, movedAt: at });
  }
  return out;
}

export const takenIds = (events: readonly StoreEvent[]): Set<number> => new Set(takenBatches(events).flatMap((t) => t.batch.reviews.map((r) => r.id)));

/** The batch written for exactly these reviews and not yet moved on, so that a second tick after a death reuses it and writes nothing new. */
export function openBatch(events: readonly StoreEvent[], key: string): TakenBatch | undefined {
  const moved = new Set(takenBatches(events).map((t) => t.batch.key));
  return events.map(batchOf).find((b) => b !== undefined && b.key === key && !moved.has(key));
}

/** The last time the task came to PR_OPEN: reviews taken before it were answered by the head that got there. */
export function lastAccept(events: readonly StoreEvent[]): number {
  let at = 0;
  for (const e of events) if (e.type === TRANSITION_EVENT_TYPE && isObj(e.payload) && e.payload["to"] === "PR_OPEN") at = e.seq;
  return at;
}

/** The reviews that the head being worked on must still answer: taken in after the last accept. Oldest first. */
export function activeBatches(events: readonly StoreEvent[]): TakenBatch[] {
  const accept = lastAccept(events);
  return takenBatches(events).filter((t) => t.movedAt > accept).map((t) => t.batch);
}

/** True when `head` is the head that a taken-in review was written against and no later head answered it. */
export const reviewOwed = (events: readonly StoreEvent[], head: string): boolean => activeBatches(events).at(-1)?.headSha === head;
