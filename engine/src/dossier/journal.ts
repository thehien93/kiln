import type { Handoff } from "../contract/index.ts";
import type { Dossier } from "./dossier.ts";
import { appendFileSafe, readFileSafe } from "./safe-fs.ts";

export const JOURNAL_FILE = "journal.ndjson";
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;

export type JournalEntry =
  | { kind: "handoff"; handoff: number; run_id: string; stage: string; attempt: number; status: string; summary: string }
  | { kind: "decision"; handoff: number; run_id: string; index: number; what: string; why: string }
  | { kind: "dead_end"; handoff: number; run_id: string; index: number; tried: string; why_failed: string }
  | { kind: "note"; handoff: number; run_id: string; index: number; text: string };

export type Journal = {
  entries: readonly JournalEntry[];
  /** Lines that were not valid JSON (a write killed half way). They are skipped, never repaired in place. */
  skippedLines: number;
};

function key(e: JournalEntry): string {
  return `${e.handoff}:${e.kind}:${"index" in e ? e.index : 0}`;
}

/** The journal lines of one stored handoff: one `handoff` marker, then its decisions, dead ends and notes. */
export function journalEntries(h: Handoff, number: number): JournalEntry[] {
  const base = { handoff: number, run_id: h.run_id };
  return [
    { kind: "handoff", ...base, stage: h.stage, attempt: h.attempt, status: h.status, summary: h.summary },
    ...h.decisions.map((d, index): JournalEntry => ({ kind: "decision", ...base, index, what: d.what, why: d.why })),
    ...h.dead_ends.map((d, index): JournalEntry => ({ kind: "dead_end", ...base, index, tried: d.tried, why_failed: d.why_failed })),
    ...h.notes.map((text, index): JournalEntry => ({ kind: "note", ...base, index, text })),
  ];
}

/** Read the journal. Entries repeated by a retry (same handoff, kind and index) appear once. */
export function readJournal(d: Dossier): Journal {
  const buf = readFileSafe(d.root, [JOURNAL_FILE], MAX_JOURNAL_BYTES);
  if (buf === undefined) return { entries: [], skippedLines: 0 };
  const seen = new Set<string>();
  const entries: JournalEntry[] = [];
  let skippedLines = 0;
  for (const line of buf.toString("utf8").split("\n")) {
    if (line === "") continue;
    let e: JournalEntry;
    try {
      e = JSON.parse(line) as JournalEntry;
    } catch {
      skippedLines++;
      continue;
    }
    if (typeof e !== "object" || e === null || typeof e.handoff !== "number") {
      skippedLines++;
      continue;
    }
    if (seen.has(key(e))) continue;
    seen.add(key(e));
    entries.push(e);
  }
  return { entries, skippedLines };
}

/**
 * Append one handoff's entries in a single write, unless its marker is already there. Returns whether it wrote. A crash between
 * storing a handoff and its journal lines is healed by calling this again (storeHandoff and healJournal do).
 */
export function appendJournal(d: Dossier, h: Handoff, number: number): boolean {
  const have = readJournal(d).entries.some((e) => e.kind === "handoff" && e.handoff === number);
  if (have) return false;
  const text = journalEntries(h, number).map((e) => `${JSON.stringify(e)}\n`).join("");
  // A torn last line from an earlier kill has no newline: start on a fresh line.
  const buf = readFileSafe(d.root, [JOURNAL_FILE], MAX_JOURNAL_BYTES);
  const lead = buf !== undefined && buf.length > 0 && buf[buf.length - 1] !== 0x0a ? "\n" : "";
  appendFileSafe(d.root, [JOURNAL_FILE], new TextEncoder().encode(lead + text));
  return true;
}
