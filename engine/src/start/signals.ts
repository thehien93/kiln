/** What the shutdown needs from the process: the two signals, and a way to leave at once on the second one. */
export type SignalHost = {
  on(signal: "SIGTERM" | "SIGINT", fn: () => void): unknown;
  off(signal: "SIGTERM" | "SIGINT", fn: () => void): unknown;
  exit(code: number): never;
};

/**
 * SIGTERM and SIGINT start a clean stop (`ctl` aborts: no new dispatch, running work is told, slots are released, exit 0).
 * A second signal while it stops leaves at once with 130: a person who presses twice means it. Returns the function that
 * removes the handlers.
 */
export function installShutdown(ctl: AbortController, host: SignalHost, say: (s: string) => void): () => void {
  const handler = (): void => {
    if (ctl.signal.aborted) {
      say("kiln: second signal: leaving now; slots may be left over and are removed at the next start\n");
      host.exit(130);
    }
    say("kiln: stopping: no new dispatch, running work is asked to stop (press again to leave at once)\n");
    ctl.abort(new Error("shutdown signal"));
  };
  host.on("SIGTERM", handler);
  host.on("SIGINT", handler);
  return () => { host.off("SIGTERM", handler); host.off("SIGINT", handler); };
}
