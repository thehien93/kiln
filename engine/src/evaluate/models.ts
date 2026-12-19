import { EvaluateFailure } from "./errors.ts";

export type AgentIdentity = { runtime: string; model: string };

/**
 * A model name reduced to what it provably is. `alias` names only a family (`sonnet`, `opus`): the version it
 * points to changes over time and cannot be resolved here, so an alias may be any model of its family.
 * `unknown` is a spelling this module cannot read: it is never "different" (spec 6.3 fails closed).
 */
export type ModelKey =
  | { kind: "id"; runtime: string; family: string; id: string }
  | { kind: "alias"; runtime: string; families: readonly string[] }
  | { kind: "unknown"; runtime: string };

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku"] as const;
const ALIASES: Readonly<Record<string, readonly string[]>> = { opus: ["opus"], sonnet: ["sonnet"], haiku: ["haiku"], opusplan: ["opus", "sonnet"] };

/** Provider prefixes of the same model: `anthropic/`, Bedrock `anthropic.` and `us.anthropic.`, Vertex `@date`. */
function strip(raw: string): string {
  let m = raw.trim().toLowerCase();
  m = m.replace(/\[[a-z0-9]+\]$/, ""); // context suffix such as [1m]
  m = m.replace(/^(?:[a-z0-9-]+\/)+/, ""); // anthropic/, vertex_ai/
  m = m.replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, "");
  m = m.replace(/-v\d+:\d+$/, ""); // Bedrock revision
  m = m.replace(/@\d{8}$/, "").replace(/-latest$/, "").replace(/-\d{8}$/, "");
  return m;
}

function claudeKey(raw: string): ModelKey {
  const m = strip(raw);
  const alias = ALIASES[m];
  if (alias !== undefined) return { kind: "alias", runtime: "claude", families: alias };
  // claude-sonnet-4-5, claude-opus-4-1, claude-3-5-haiku, claude-haiku-4-5: family and a numeric version in any order.
  const parts = /^claude-(.+)$/.exec(m)?.[1]?.split("-") ?? [];
  const families = parts.filter((p) => (CLAUDE_FAMILIES as readonly string[]).includes(p));
  const version = parts.filter((p) => /^\d{1,2}$/.test(p));
  if (families.length !== 1 || parts.length !== families.length + version.length || version.length === 0) return { kind: "unknown", runtime: "claude" };
  return { kind: "id", runtime: "claude", family: families[0]!, id: `${families[0]!}-${version.join(".")}` };
}

function codexKey(raw: string): ModelKey {
  const m = strip(raw);
  // gpt-5, gpt-5.1-codex, gpt-5-codex-mini, o3, o4-mini: the whole normalised name is the identity.
  if (/^(?:gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*|o\d+(?:-[a-z0-9]+)*)$/.test(m)) return { kind: "id", runtime: "codex", family: m.split("-")[0]!, id: m };
  return { kind: "unknown", runtime: "codex" };
}

export function modelKey(a: AgentIdentity): ModelKey {
  if (a.runtime === "claude") return claudeKey(a.model);
  if (a.runtime === "codex") return codexKey(a.model);
  return { kind: "unknown", runtime: a.runtime };
}

/** True when the two cannot be told apart: same runtime and the same id, or an alias that covers the other's family. */
function mayBeSame(a: ModelKey, b: ModelKey): boolean {
  if (a.kind === "unknown" || b.kind === "unknown") return true;
  if (a.runtime !== b.runtime) return false;
  if (a.kind === "id" && b.kind === "id") return a.id === b.id;
  if (a.kind === "alias" && b.kind === "alias") return a.families.some((f) => b.families.includes(f));
  const [alias, id] = a.kind === "alias" ? [a, b] : [b, a];
  return alias.kind === "alias" && id.kind === "id" && alias.families.includes(id.family);
}

/**
 * Spec 6.3: the evaluator's (runtime, model) must differ from every implement run of the task. Throws
 * `evaluator_same_as_implementer` (policy) when it may be the same, `evaluator_model_unknown` (config) when a name
 * cannot be read: with an unreadable name the engine cannot prove a difference, so nothing starts.
 * The implementers come from the caller: the engine's own records (project.yaml and what it spawned), never the
 * `agent` field of a handoff or verdict, which the agent wrote itself.
 */
export function assertEvaluatorDiffers(evaluator: AgentIdentity, implementers: readonly AgentIdentity[]): void {
  if (implementers.length === 0) throw new EvaluateFailure("evaluator_model_unknown", "no implement run to compare the evaluator with: the caller must pass them");
  const e = modelKey(evaluator);
  if (e.kind === "unknown") throw new EvaluateFailure("evaluator_model_unknown", `evaluator ${evaluator.runtime} model ${JSON.stringify(evaluator.model.slice(0, 80))} cannot be read`);
  for (const i of implementers) {
    const k = modelKey(i);
    if (k.kind === "unknown") throw new EvaluateFailure("evaluator_model_unknown", `implementer ${i.runtime} model ${JSON.stringify(i.model.slice(0, 80))} cannot be read`);
    if (mayBeSame(e, k)) throw new EvaluateFailure("evaluator_same_as_implementer", `evaluator (${evaluator.runtime}, ${evaluator.model}) may be the implementer (${i.runtime}, ${i.model})`);
  }
}
