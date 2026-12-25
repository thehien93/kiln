import type { DatabaseSync } from "node:sqlite";
import { cleanText } from "../metrics/index.ts";

/** Notices `kiln status` lists. More is said, never silently cut. */
export const MAX_STATUS_NOTICES = 20;

type Row = { project: string; kind: string; text: string; last_at: string; count: number };

/**
 * What the reconciler wants a person to see (#168), newest first, over every project. Read-only. A database from before the
 * table existed has no notices to show, which is not an error. Every string goes through cleanText (L146).
 */
export function noticeLines(db: DatabaseSync): string[] {
  let rows: Row[];
  let dropped: number;
  try {
    rows = db.prepare("SELECT project, kind, text, last_at, count FROM human_notices ORDER BY seq DESC LIMIT ?").all(MAX_STATUS_NOTICES + 1) as Row[];
    dropped = (db.prepare("SELECT COALESCE(SUM(d), 0) AS s FROM (SELECT MAX(dropped) AS d FROM human_notices GROUP BY project, kind)").get() as { s: number }).s;
  } catch (e) {
    if (e instanceof Error && /no such table/.test(e.message)) return [];
    throw e;
  }
  if (rows.length === 0) return [];
  const c = cleanText;
  return [
    "",
    "Notices for a person (newest first):",
    ...rows.slice(0, MAX_STATUS_NOTICES).map((r) => `  ${c(r.last_at, 40)} [${c(r.project, 60)}] ${c(r.kind, 40)}${r.count > 1 ? ` (x${r.count})` : ""}: ${c(r.text, 400)}`),
    ...(rows.length > MAX_STATUS_NOTICES ? [`  ... and more, older than these`] : []),
    ...(dropped > 0 ? [`  ${dropped} older notice(s) were replaced to keep the list short`] : []),
  ];
}
