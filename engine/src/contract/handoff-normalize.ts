import { repoPathProblem } from "./text.ts";
import type { Handoff } from "./types.ts";

export type DroppedPath = {
  field: "files_touched" | "context_pointers" | "verify_ref";
  /** The offending value, cut to 200 characters. */
  value: string;
  reason: string;
};

// CSI sequences (colours, cursor), OSC sequences (titles, hyperlinks), and any other ESC + one character.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g;
const STRIP = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g;

/** Free text: CRLF and CR become LF, ANSI escapes and control characters other than LF and TAB are removed. */
export function normalizeText(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(ANSI, "").replace(STRIP, "");
}

/** One-line text: as normalizeText, then lines are joined with a single space. */
export function normalizeLine(s: string): string {
  return normalizeText(s).replace(/\t/g, " ").split("\n").map((l) => l.trim()).filter((l) => l !== "").join(" ");
}

function relativeTo(workspaceDir: string | undefined, value: string): string {
  if (workspaceDir === undefined) return value;
  const root = workspaceDir.replace(/\/+$/, "");
  if (root === "") return value;
  return value.startsWith(`${root}/`) ? value.slice(root.length + 1) : value;
}

function cut(v: string): string {
  return v.length > 200 ? `${v.slice(0, 200)}...` : v;
}

/** Informational paths: made relative to workspaceDir when possible, dropped (and reported) when still unusable. */
function cleanPath(value: string, field: DroppedPath["field"], workspaceDir: string | undefined, dropped: DroppedPath[]): string | undefined {
  const rel = relativeTo(workspaceDir, value);
  const problem = repoPathProblem(rel, { allowGlobChars: true });
  if (problem === undefined) return rel;
  dropped.push({ field, value: cut(value), reason: problem });
  return undefined;
}

/**
 * Cleans the parts of a handoff that are informational. Returns a new object; the input is not touched.
 * Strict fields (task_id, run_id, completed_steps, agent, enums) are left as they are for the checks to judge.
 */
export function normalizeHandoff(h: Handoff, workspaceDir: string | undefined): { handoff: Handoff; dropped: DroppedPath[] } {
  const dropped: DroppedPath[] = [];
  const paths = (list: string[], field: "files_touched" | "context_pointers") =>
    list.flatMap((v) => {
      const p = cleanPath(v, field, workspaceDir, dropped);
      return p === undefined ? [] : [p];
    });
  const blocker = h.blocker === null ? null : normalizeText(h.blocker);
  const handoff: Handoff = {
    ...h,
    summary: normalizeText(h.summary),
    next_steps: h.next_steps.map(normalizeLine),
    files_touched: paths(h.files_touched, "files_touched"),
    decisions: h.decisions.map((d) => ({ what: normalizeText(d.what), why: normalizeText(d.why) })),
    dead_ends: h.dead_ends.map((d) => ({ tried: normalizeText(d.tried), why_failed: normalizeText(d.why_failed) })),
    notes: h.notes.map(normalizeText),
    open_questions: h.open_questions.map(normalizeText),
    blocker: blocker === null || blocker.trim() === "" ? null : blocker,
    verify_ref: h.verify_ref === null ? null : (cleanPath(h.verify_ref, "verify_ref", workspaceDir, dropped) ?? null),
    context_pointers: paths(h.context_pointers, "context_pointers"),
  };
  return { handoff, dropped };
}
