/**
 * A person's head voids what was recorded before it (spec 4.2, line 320: "huỷ mọi head/verdict đã accept trước đó"). The event is
 * written by the act of the person (`kiln resume`) in the same transaction as the move, with the full SHA of the head: the
 * verdicts, verify results of the gates, findings and diff checks BEFORE it do not count any more, even for the same SHA (a person
 * can push back to a head that was accepted once). Progress of the engine's own checkpoints is not a verdict and is read as before.
 */
export const HEAD_ADOPTED_EVENT = "task.head_adopted";

type Seq = { seq: number; type: string; payload?: unknown };

/** The events that still count: the ones after the newest adoption. Order and identity are kept. */
export function eventsInForce<E extends Seq>(events: readonly E[]): E[] {
  let cut = 0;
  for (const e of events) if (e.type === HEAD_ADOPTED_EVENT && e.seq > cut) cut = e.seq;
  return cut === 0 ? [...events] : events.filter((e) => e.seq > cut);
}

/** The head a person's act took in, when it is the newest adoption of the task. */
export function adoptedHead(events: readonly Seq[]): string | undefined {
  let best: Seq | undefined;
  for (const e of events) if (e.type === HEAD_ADOPTED_EVENT && (best === undefined || e.seq > best.seq)) best = e;
  const sha = fieldOf(best?.payload, "sha");
  return typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
}

/** One field of an event payload that nobody has checked: the value, or undefined when the payload is not an object or lacks the field. Never a cast. */
export function fieldOf(payload: unknown, key: string): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  return Object.entries(payload).find(([k]) => k === key)?.[1];
}
