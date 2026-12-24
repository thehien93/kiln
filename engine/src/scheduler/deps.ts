// depends_on (spec 3): satisfied by merge SHAs, never by the state of the prerequisite.

export interface DepEvent {
  taskId: string;
  type: string;
  payload: unknown;
}

export const MERGED = "task.merged";
export const REVERTED = "task.reverted";

/** `wedding-invite#140@v2` and `wedding-invite#140` are the same task_id: depends_on merges all versions. */
export function baseTaskId(id: string): string {
  return id.replace(/@v\d+$/, "");
}

const isSha = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The SHAs of every `task.reverted` event. A revert is about a merge SHA, whichever task wrote the event. */
export function revertedShas(events: readonly DepEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    const sha = e.type === REVERTED ? (e.payload as { sha?: unknown } | null)?.sha : undefined;
    if (isSha(sha)) out.add(sha);
  }
  return out;
}

/** The merge SHAs of one prerequisite that count: the SHA and everything in `builtOn` are not reverted. */
export function effectiveMerges(dep: string, events: readonly DepEvent[], reverted: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type !== MERGED || baseTaskId(e.taskId) !== baseTaskId(dep)) continue;
    const p = e.payload as { mergeSha?: unknown; builtOn?: unknown; by?: unknown; acVerifiedPatchId?: unknown } | null;
    // An event that does not parse is not a merge: it can never satisfy a dependency.
    if (!p || !isSha(p.mergeSha) || !Array.isArray(p.builtOn) || !p.builtOn.every(isSha)) continue;
    // Closed by default (spec 3): a person's merge counts; an engine merge counts only with the patch-id of its AC check.
    // Comparing that id with the merge commit's own is left to the merge queue, which does not exist yet.
    if (p.by !== "human" && !(p.by === "engine" && isSha(p.acVerifiedPatchId))) continue;
    if (reverted.has(p.mergeSha) || p.builtOn.some((s) => reverted.has(s))) continue;
    out.push(p.mergeSha);
  }
  return out;
}

/**
 * True when every id in `dependsOn` has at least one merge SHA, of any version, that is not reverted and whose
 * `builtOn` SHAs are not reverted. The state of the prerequisite is not read: MERGED, LEARNING, DONE, and a CANCELLED
 * v1 merged by hand all count.
 */
export function depsSatisfied(dependsOn: readonly string[], events: readonly DepEvent[]): boolean {
  const reverted = revertedShas(events);
  return dependsOn.every((dep) => effectiveMerges(dep, events, reverted).length > 0);
}
