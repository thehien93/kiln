export interface HeartbeatOptions {
  /** Milliseconds, injected. */
  now: () => number;
  /** Renew the lease at most this often while events arrive (spec 4.3: 60 s). */
  heartbeatMs: number;
  /** No event for this long is a stall (spec 4.3: 5 minutes). */
  stallMs: number;
  /** Renew the lease. A throw is passed to `onRenewError`; the next event tries again. */
  renew: () => void;
  onRenewError: (err: unknown) => void;
}

export interface Heartbeat {
  /** The agent produced an event: renew the lease if the last renewal is a heartbeat period old. */
  event(): void;
  /** True once no event arrived for `stallMs`. */
  stalled(): boolean;
}

/** Heartbeat and stall detection of one run. A silent agent does not renew: its lease is left to run out. */
export function createHeartbeat(o: HeartbeatOptions): Heartbeat {
  if (!(o.heartbeatMs > 0) || !(o.stallMs > o.heartbeatMs)) throw new RangeError("stallMs must be larger than heartbeatMs, both positive");
  const start = o.now();
  let lastEvent = start;
  let lastRenew = start;
  return {
    event() {
      const t = o.now();
      lastEvent = t;
      if (t - lastRenew < o.heartbeatMs) return;
      try {
        o.renew();
        lastRenew = t;
      } catch (err) {
        o.onRenewError(err);
      }
    },
    stalled: () => o.now() - lastEvent >= o.stallMs,
  };
}
