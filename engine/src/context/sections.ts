import type { Handoff, VerifyResult } from "../contract/index.ts";
import { clip, sanitize } from "./fence.ts";

export type NumberedHandoff = { number: number; handoff: Handoff };

/** Per-field limits for text that came from agents, in code points. Clipping is reported, never silent. */
export const LIMITS = Object.freeze({ learnedField: 600, handoffField: 4000, verifySummary: 1500, lesson: 4000 });

const norm = (s: string): string => sanitize(s).normalize("NFC").replace(/\s+/g, " ").trim();
const pad = (n: number): string => String(n).padStart(3, "0");

/**
 * dead_ends and decisions from every handoff, newest handoff first, duplicates (same text after whitespace
 * normalization) dropped keeping the newest. Dead ends come before decisions, so a cut from the end removes
 * decisions first, then the oldest entries. Each entry is one JSON line: JSON escaping keeps free text on a
 * single line.
 */
export function mergeLearned(handoffs: readonly NumberedHandoff[], truncated: Set<string>): string[] {
  const newestFirst = [...handoffs].sort((a, b) => b.number - a.number);
  const seen = new Set<string>();
  const deadEnds: string[] = [];
  const decisions: string[] = [];
  const field = (s: string): string => {
    const c = clip(sanitize(s).trim(), LIMITS.learnedField);
    if (c.clipped) truncated.add("learned");
    return c.text;
  };
  for (const { number, handoff } of newestFirst) {
    for (const d of handoff.dead_ends) {
      const key = `d\0${norm(d.tried)}\0${norm(d.why_failed)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deadEnds.push(JSON.stringify({ from: pad(number), dead_end: { tried: field(d.tried), why_failed: field(d.why_failed) } }));
    }
    for (const d of handoff.decisions) {
      const key = `c\0${norm(d.what)}\0${norm(d.why)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      decisions.push(JSON.stringify({ from: pad(number), decision: { what: field(d.what), why: field(d.why) } }));
    }
  }
  return [...deadEnds, ...decisions];
}

/**
 * Spec 5.3 item 5: the failing tiers and their summaries, nothing else from the verify output. `overview` is
 * built from the closed tier and status enums, so it is safe outside a fence. Entries are the failing tiers'
 * summaries, ANSI stripped and clipped.
 */
export function condenseVerify(result: VerifyResult, truncated: Set<string>): { overview: string; entries: string[] } {
  const overview = result.tiers.map((t) => `${t.tier} ${t.status}`).join(", ");
  const entries: string[] = [];
  for (const t of result.tiers) {
    if (t.status !== "fail") continue;
    const c = clip(sanitize(t.summary ?? "").trim(), LIMITS.verifySummary);
    if (c.clipped) truncated.add("verify");
    entries.push(JSON.stringify({ tier: t.tier, summary: c.text === "" ? "(no summary)" : c.text }));
  }
  return { overview, entries };
}

const HANDOFF_KEYS = [
  "run_id", "stage", "attempt", "status", "summary", "completed_steps", "next_steps", "files_touched",
  "notes", "open_questions", "blocker", "verify_ref",
] as const;

/** A handoff as pretty JSON in a fixed key order, without `omit` keys. Long strings are clipped and reported. */
export function renderHandoff(h: Handoff, omit: readonly (typeof HANDOFF_KEYS)[number][], truncated: Set<string>): string {
  const clipAll = (v: unknown): unknown => {
    if (typeof v === "string") {
      const c = clip(sanitize(v), LIMITS.handoffField);
      if (c.clipped) truncated.add("handoff");
      return c.text;
    }
    if (Array.isArray(v)) return v.map(clipAll);
    return v;
  };
  const out: Record<string, unknown> = {};
  for (const k of HANDOFF_KEYS) if (!omit.includes(k)) out[k] = clipAll(h[k]);
  return JSON.stringify(out, null, 2);
}

const POINTER = /^[\p{L}\p{N}._\-/]+$/u;

/** A repo-relative path made only of letters, digits and `._-/`: no `..`, no leading slash, no spaces. */
export function safePointer(p: string): boolean {
  return p.length > 0 && p.length <= 200 && POINTER.test(p) && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "");
}
