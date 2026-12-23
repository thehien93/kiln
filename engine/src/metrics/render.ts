import { cleanText, markdownText } from "./sanitize.ts";
import type { Metric, MetricName } from "./metrics.ts";
import { MAX_LISTED } from "./snapshot.ts";
import type { Snapshot } from "./snapshot.ts";
import type { Malformed } from "./events.ts";
import type { Window } from "./window.ts";

export const METRIC_LABELS: Record<MetricName, string> = {
  autonomous_completion_rate: "Autonomous completion rate",
  human_interventions_per_task: "Human interventions per task",
  first_pass_verify_rate: "First-pass verify rate",
  evaluator_catch_rate: "Evaluator catch rate",
  revert_rate: "Revert rate",
  cost_per_merged_task: "Cost per merged task",
  time_per_merged_task: "Time per merged task",
  blocked_by_spec_rate: "Blocked-by-spec rate",
};

export const usd = (v: number): string => `$${v.toFixed(4)}`;

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m ${String(s % 60).padStart(2, "0")}s`;
}

export function formatMetric(m: Metric): string {
  if (m.status === "no_data") return "no data";
  if (m.status === "no_source") return "no source yet";
  if (m.unit === "ratio") return `${(m.value * 100).toFixed(1)}% (${m.numerator}/${m.denominator})`;
  if (m.unit === "usd") return `${usd(m.value)} (${usd(m.numerator)} over ${m.denominator})`;
  if (m.unit === "ms") return `${duration(m.value)} (${m.denominator} tasks)`;
  return `${m.value.toFixed(2)} (${m.numerator}/${m.denominator})`;
}

export function malformedLines(list: readonly Malformed[], clean: (s: string) => string, limit = 20): string[] {
  const out = list.slice(0, limit).map((m) => `${m.kind} ${clean(m.id)} (${clean(m.type)}): ${clean(m.why)}`);
  if (list.length > limit) out.push(`... and ${list.length - limit} more`);
  return out;
}

function listed<T>(items: readonly T[], line: (t: T) => string): string[] {
  const out = items.slice(0, MAX_LISTED).map(line);
  if (items.length > MAX_LISTED) out.push(`  ... and ${items.length - MAX_LISTED} more`);
  return out;
}

/** The text of `kiln status`. Every string that came from the database goes through cleanText. */
export function renderStatus(s: Snapshot, now: Date): string {
  const c = cleanText;
  const lines = [`kiln status at ${now.toISOString()}`, "", "Tasks per state:"];
  lines.push(...(s.tasksPerState.length === 0 ? ["  (no tasks)"] : listed(s.tasksPerState, ([k, n]) => `  ${c(k, 40)}: ${n}`)));
  lines.push("", `Runs in progress: ${s.runsInProgress.length}`, ...listed(s.runsInProgress, (r) => `  ${c(r.taskId)} ${c(r.role, 40)} since ${c(r.since, 40)}`));
  lines.push("", `Blocked tasks: ${s.blocked.length}`, ...listed(s.blocked, (b) => `  ${c(b.taskId)} [${c(b.project, 60)}]: ${c(b.reason)}${b.detail === "" ? "" : ` (${c(b.detail)})`}`));
  lines.push("", `Active kill switches: ${s.switches.length}`, ...listed(s.switches, (k) => `  ${c(k.name, 80)} set by ${c(k.source, 80)}${k.at === "" ? "" : ` at ${c(k.at, 40)}`}`));
  lines.push("", `Cost today (${s.costToday.date}, ${c(s.costToday.tz, 64)}): ${usd(s.costToday.usd)}`);
  if (s.malformed.length > 0) lines.push("", `Malformed records: ${s.malformed.length} (not used in any number above)`, ...malformedLines(s.malformed, (x) => c(x, 80)).map((l) => `  ${l}`));
  return `${lines.join("\n")}\n`;
}

export type ReportInput = {
  date: string;
  window: Window;
  metrics: Metric[];
  created: number;
  merged: number;
  costUsd: number;
  blocked: { taskId: string; reason: string }[];
  malformed: readonly Malformed[];
};

/** The daily report: deterministic markdown, a pure function of its input. */
export function renderReport(r: ReportInput): string {
  const m = markdownText;
  const lines = [
    `# Kiln daily report ${r.date}`, "",
    `Time zone: ${m(r.window.tz, 64)}. Window: ${r.window.from.toISOString()} to ${r.window.to.toISOString()} (end excluded).`, "",
    "## Metrics", "", "| Metric | Result | Basis |", "|---|---|---|",
    ...r.metrics.map((x) => `| ${METRIC_LABELS[x.name]} | ${formatMetric(x)} | ${x.note} |`),
    "", "## Activity", "",
    `- Tasks created: ${r.created}`, `- Tasks merged: ${r.merged}`, `- Cost of runs in the window: ${usd(r.costUsd)}`,
    `- Tasks blocked: ${r.blocked.length}`, ...r.blocked.slice(0, MAX_LISTED).map((b) => `  - ${m(b.taskId)}: ${m(b.reason)}`),
    ...(r.blocked.length > MAX_LISTED ? [`  - ... and ${r.blocked.length - MAX_LISTED} more`] : []),
    "", "## Data quality", "",
    r.malformed.length === 0 ? "- Malformed records: 0" : `- Malformed records: ${r.malformed.length} (not used in any number above)`,
    ...malformedLines(r.malformed, (x) => m(x, 80)).map((l) => `  - ${l}`),
  ];
  return `${lines.join("\n")}\n`;
}
