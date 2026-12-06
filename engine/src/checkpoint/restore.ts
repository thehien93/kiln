import { AGENT_INSTRUCTION_GLOBS, compileGlobSet, matchGuardrail } from "../guardrails/index.ts";
import { CheckpointError } from "./errors.ts";

export interface IndexEntry {
  mode: string;
  sha: string;
  /** Latin-1 decoded bytes of the path, so any byte sequence survives the round trip to git. */
  path: string;
}

export interface RestoreAction {
  path: string;
  action: "restored" | "removed";
  reason: "instruction-file" | "unsafe-path" | "gitlink";
}

const GLOBS = compileGlobSet(AGENT_INSTRUCTION_GLOBS);

/** `ls-files -s -z` (index) output. */
export function parseLsFiles(buf: Buffer): IndexEntry[] {
  return buf.toString("latin1").split("\0").filter((l) => l !== "").map((l) => {
    const m = /^([0-7]{6}) ([0-9a-f]{40}) [0-3]\t([\s\S]+)$/.exec(l);
    if (!m) throw new CheckpointError("H8A_INVARIANT", "unexpected ls-files line");
    return { mode: m[1]!, sha: m[2]!, path: m[3]! };
  });
}

/** `ls-tree -r -z` output. */
export function parseLsTree(buf: Buffer): IndexEntry[] {
  return buf.toString("latin1").split("\0").filter((l) => l !== "").map((l) => {
    const m = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40})\t([\s\S]+)$/.exec(l);
    if (!m) throw new CheckpointError("H8A_INVARIANT", "unexpected ls-tree line");
    return { mode: m[1]!, sha: m[3]!, path: m[4]! };
  });
}

/** A path the matcher cannot judge (backslash, `..`) counts as guarded: never treat it as unguarded. */
export function isInstructionPath(path: string): boolean {
  return classifyPath(path) !== undefined;
}

/** "instruction": matches AGENT_INSTRUCTION_GLOBS. "unsafe": the matcher cannot judge it (fail closed, own reason). */
export function classifyPath(path: string): "instruction" | "unsafe" | undefined {
  try {
    return matchGuardrail(GLOBS, path) !== undefined ? "instruction" : undefined;
  } catch {
    return "unsafe";
  }
}

export interface RestorePlan {
  /** Lines for `update-index --index-info -z`: removals first, then restores. */
  indexInfo: Buffer;
  actions: RestoreAction[];
}

/**
 * H8a at the index level. Every instruction-file path (index or parent) takes the parent's entry, or goes if the
 * parent has none; a gitlink the parent does not have also goes (an agent-made nested repo). Only differences
 * are reported.
 */
export function planRestore(index: readonly IndexEntry[], parent: readonly IndexEntry[]): RestorePlan {
  const idx = new Map(index.map((e) => [e.path, e]));
  const par = new Map(parent.map((e) => [e.path, e]));
  const removes: string[] = [];
  const sets: IndexEntry[] = [];
  const actions: RestoreAction[] = [];
  const paths = new Set([...idx.keys(), ...par.keys()]);
  for (const path of paths) {
    const have = idx.get(path);
    const want = par.get(path);
    const kind = classifyPath(path);
    const guarded = kind !== undefined;
    const nested = have !== undefined && have.mode === "160000" && (want === undefined || want.sha !== have.sha || want.mode !== have.mode);
    if (!guarded && !nested) continue;
    if (have?.mode === want?.mode && have?.sha === want?.sha) continue;
    const reason = kind === "instruction" ? "instruction-file" : kind === "unsafe" ? "unsafe-path" : "gitlink";
    if (have !== undefined) removes.push(path);
    if (want !== undefined) {
      sets.push(want);
      actions.push({ path, action: "restored", reason });
    } else {
      actions.push({ path, action: "removed", reason });
    }
  }
  const zero = "0".repeat(40);
  const parts = [
    ...removes.map((p) => `0 ${zero}\t${p}\0`),
    ...sets.map((e) => `${e.mode} ${e.sha}\t${e.path}\0`),
  ];
  return { indexInfo: Buffer.from(parts.join(""), "latin1"), actions };
}

export interface RawChange {
  status: string;
  dstMode: string;
  path: string;
}

/** `diff-index --cached --raw -z --no-renames` output. */
export function parseRawDiff(buf: Buffer): RawChange[] {
  const t = buf.toString("latin1").split("\0");
  const out: RawChange[] = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const m = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([A-Z])$/.exec(t[i] ?? "");
    if (!m) throw new CheckpointError("H8A_INVARIANT", "unexpected diff-index line");
    out.push({ status: m[3]!, dstMode: m[2]!, path: t[i + 1]! });
  }
  return out;
}

/** After the restore no instruction path and no new gitlink may differ from the parent. */
export function assertRestored(changes: readonly RawChange[]): void {
  for (const c of changes) {
    if (isInstructionPath(c.path) || c.dstMode === "160000") throw new CheckpointError("H8A_INVARIANT", "an instruction file or gitlink still differs from the parent after the restore");
  }
}
