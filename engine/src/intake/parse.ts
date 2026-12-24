import { TASK_TYPES } from "./types.ts";
import type { TaskType } from "./types.ts";
import { normalize, stripHtmlComments } from "./text.ts";
import type { TrackerTicket } from "../tracker/types.ts";

export type ParsedTicket = {
  title: string;
  /** Everything outside the sections below. Hidden `<!-- -->` text is not in it. */
  description: string;
  acceptanceCriteria: string[];
  constraints: string[];
  /** Ticket numbers inside the project, as written: "140". */
  dependsOn: string[];
  /** Tokens of a depends-on line that are not `#<number>`. */
  invalidDependsOn: string[];
  /** Values of `type:<x>` labels, in label order. */
  typeLabels: string[];
};

type Section = "description" | "ac" | "constraints" | "depends";

const SECTION_NAMES: Record<string, Section> = {
  "acceptance criteria": "ac",
  "acceptance": "ac",
  "ac": "ac",
  "tiêu chí nghiệm thu": "ac",
  "constraints": "constraints",
  "ràng buộc": "constraints",
  "depends on": "depends",
  "dependencies": "depends",
  "phụ thuộc": "depends",
};

const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t#]*$/u;
const FENCE = /^ {0,3}(?:```|~~~)/;
const BULLET = /^([ \t]*)(?:[-*+]|\d{1,3}[.)])[ \t]+(.*)$/;
const CHECKBOX = /^\[[ xX]\][ \t]*/;
const DEPENDS_LINE = /^[ \t]*(?:[-*+][ \t]+)?(?:depends[ _]on|dependencies|phụ thuộc)[ \t]*:[ \t]*(.*)$/iu;
const PLACEHOLDER = /^(?:tbd|todo|n\/a|na|none|tba|\?+|-+|_+|\.{2,}|…+)$/i;
const GHERKIN_SKELETON = /^(?:(?:given|when|then|and|but)[ \t]*(?:\.{2,}|…|<[^<>]*>)?[ \t]*)+$/i;

function headingSection(line: string): Section | "other" | undefined {
  const m = HEADING.exec(line);
  if (m === null) return undefined;
  const name = (m[1] ?? "").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
  return SECTION_NAMES[name] ?? "other";
}

export function isPlaceholder(item: string): boolean {
  const t = item.trim();
  return t === "" || PLACEHOLDER.test(t) || GHERKIN_SKELETON.test(t);
}

function listItems(lines: readonly string[]): string[] {
  const items: string[] = [];
  let open = false;
  const hasBullets = lines.some((l) => BULLET.test(l));
  for (const line of lines) {
    const b = BULLET.exec(line);
    if (b !== null) {
      items.push((b[2] ?? "").replace(CHECKBOX, "").trim());
      open = true;
    } else if (line.trim() === "") open = false;
    else if (open && /^[ \t]/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
    else if (!hasBullets) {
      // Prose paragraphs (a Gherkin scenario written without bullets): one item per paragraph.
      if (!open) items.push("");
      items[items.length - 1] += `${items[items.length - 1] === "" ? "" : " "}${line.trim()}`;
      open = true;
    }
  }
  return items.map((i) => i.trim()).filter((i) => !isPlaceholder(i));
}

/** Splits a ticket into the parts the task contract and the hash need. Never throws: unclear input gives fewer items, and the gate decides. */
export function parseTicket(ticket: TrackerTicket): ParsedTicket {
  const lines = stripHtmlComments(normalize(ticket.body)).split("\n");
  const sections: Record<Section, string[]> = { description: [], ac: [], constraints: [], depends: [] };
  const dependsRaw: string[] = [];
  let current: Section = "description";
  let fenced = false;
  for (const line of lines) {
    if (FENCE.test(line)) fenced = !fenced;
    const h = fenced ? undefined : headingSection(line);
    if (h !== undefined) {
      current = h === "other" ? "description" : h;
      if (h === "other") sections.description.push(line);
      continue;
    }
    const d = fenced ? null : DEPENDS_LINE.exec(line);
    if (d !== null) dependsRaw.push(d[1] ?? "");
    else sections[current].push(line);
  }
  for (const item of listItems(sections.depends)) dependsRaw.push(item);
  const tokens = dependsRaw.flatMap((r) => r.split(/[\s,;]+/u)).filter((t) => t !== "");
  const dependsOn: string[] = [];
  const invalidDependsOn: string[] = [];
  for (const t of tokens) {
    const m = /^#([1-9][0-9]{0,9})$/.exec(t);
    if (m === null) invalidDependsOn.push(t.slice(0, 80));
    else if (!dependsOn.includes(m[1]!)) dependsOn.push(m[1]!);
  }
  const typeLabels = ticket.labels.flatMap((l) => (l.toLowerCase().startsWith("type:") ? [l.slice(5).trim().toLowerCase()] : []));
  return {
    title: normalize(ticket.title).replace(/\s+/g, " ").trim(),
    description: sections.description.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    acceptanceCriteria: listItems(sections.ac),
    constraints: listItems(sections.constraints),
    dependsOn,
    invalidDependsOn,
    typeLabels,
  };
}

/** The task type: the one `type:<x>` label, or `feature` without one. Two different labels, or an unknown value, give undefined. */
export function taskTypeOf(parsed: ParsedTicket): TaskType | undefined {
  const distinct = [...new Set(parsed.typeLabels)];
  if (distinct.length === 0) return "feature";
  const only = distinct[0];
  return distinct.length === 1 && TASK_TYPES.includes(only as TaskType) ? (only as TaskType) : undefined;
}
