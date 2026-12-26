import { cleanText } from "../state/clean.ts";
import type { CleanText } from "../state/clean.ts";
import { recordEngineEvent } from "../store/index.ts";
import type { Store } from "../store/index.ts";

const MAX_TEXT = 300;

/** What a person sees of a failure: its class name and message, sanitized, redacted and cut. Never the stack. */
export function describeError(err: unknown, redact: (t: string) => string): CleanText {
  const name = err instanceof Error ? err.name : "Error";
  const message = err instanceof Error ? err.message : String(err);
  return cleanText(`${name}: ${message}`, redact, MAX_TEXT);
}

export type Reporter = {
  /** An engine event for a person (`kiln status` shows the newest) and one line on stderr. It never throws: a failing record goes to stderr only. */
  event(kind: string, text: CleanText, taskId?: string): void;
  error(kind: string, err: unknown, taskId?: string): void;
};

export function makeReporter(o: { store: Store; project: string; redact: (t: string) => string; line: (s: string) => void }): Reporter {
  const event = (kind: string, text: CleanText, taskId?: string): void => {
    try {
      recordEngineEvent(o.store, { project: o.project, kind, text, ...(taskId === undefined ? {} : { taskId }) });
    } catch (e) {
      o.line(`kiln: could not record the engine event ${kind}: ${describeError(e, o.redact)}\n`);
    }
    o.line(`kiln: ${kind}${taskId === undefined ? "" : ` (${cleanText(taskId, o.redact, 100)})`}: ${text}\n`);
  };
  return { event, error: (kind, err, taskId) => event(kind, describeError(err, o.redact), taskId) };
}
