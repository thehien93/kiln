import { RUNNER_UID } from "../workspace/index.ts";
import { docker, runDocker } from "../workspace/docker-cli.ts";
import { ContractError } from "../contract/errors.ts";
import type { GlobSet } from "../guardrails/index.ts";
import { DOCKER_CALL_MS, KERNEL_KILL_ATTEMPTS, killedByKernel, makeContainer, removeContainer } from "./docker-run.ts";
import type { RunCtx } from "./docker-run.ts";
import { isGuarded } from "./grader-files.ts";
import { show } from "./show.ts";
import { LISTING_MAX_BYTES } from "./listing-budget.ts";
export { show } from "./show.ts";

/**
 * What the check does not look at, and what binds it instead (L87). Each is a skip because another step of the engine
 * binds it, and each has a test that plants something there:
 * - Everything below a `dependency_path`: the engine empties each such path itself before the install (prepareDependencies),
 *   the install is from the lockfile with no scripts, the rebuild is the allowlist, and verify mounts the checkout read-only.
 * - Symlinks, special files and `.git` inside `writable_paths`: the engine empties those paths after this check (step 4);
 *   what verify writes there is checked again after verify, and a guardrail-named file there is a problem.
 * - A directory whose name matches a guardrail glob: only files are guarded; the files below it are compared one by one,
 *   and a directory where a guarded file should be is `parent` or `notfile`.
 * - The content of a symlink the graded tree has: it is the graded commit's own text, in the checkout as in the tree.
 * - Files that no glob guards (the sources): they are what verify grades, not what grades them.
 * - Mounted guardrail files in the verify container: they are the /grader bytes there; the check still compares the
 *   checkout's own copy because the install container saw it too.
 */
/** Limits of the check. A head that goes over them is refused (a verdict), not passed. */
export const INTEGRITY_LIMITS = { maxEntries: 300_000, maxOutputBytes: LISTING_MAX_BYTES, timeoutMs: 10 * 60_000, maxProblems: 20 } as const;

export type IntegrityLimits = { [K in keyof typeof INTEGRITY_LIMITS]: number };

export interface IntegrityPlan {
  /** Guardrail globs of the graded version (kit, project, caller). */
  globs: GlobSet;
  /** Guardrail files and manifests of the graded version: what `/grader` holds. */
  expected: ReadonlySet<string>;
  /**
   * Every symlink of the graded checkout, guarded or not, with the base64 of its target. Outside writable_paths and dependency_paths a link
   * must exist here AND keep exactly this target: what a guarded name is bound to includes the links on the way to it, the unguarded ones too.
   */
  linkTargets: ReadonlyMap<string, string>;
  /** Directories that a bound guardrail link ends at: nothing may be added to them (a tool that reads the directory would see it). */
  sealedDirs: readonly string[];
  /** Guardrail-named symlinks of the graded tree that are bound (they end at guarded files of the tree): path to base64 of the target. They are not mounted. */
  guardedLinks: ReadonlyMap<string, string>;
  /** Names graded as absent (guardrail symlinks out of the repository): nothing may exist there, before or after verify. */
  absent: ReadonlySet<string>;
  /** Skipped by the helper (spec 7.4 step 3). */
  dependencyPaths: readonly string[];
  /** Checked for guardrail-like files too (spec: "also in writable_paths"), but may hold links and caches. */
  writablePaths: readonly string[];
}

export interface Listed {
  entries: { path: string | undefined; type: string }[];
  /** Records `X`: a file of /grader that is not there unchanged, a dependency path that is not a directory, an unreadable path. */
  flagged: { path: string | undefined; reason: string }[];
  count: number;
  /** Records `T`: the target of a symlink, as base64 of its bytes, by path. */
  links: Map<string, string>;
  /** `T` records that do not directly follow the `E` record of a symlink with that path, or a second `T` for one path: a fault of the listing, a problem for the head. */
  linkFaults: string[];
}

const STRICT = new TextDecoder("utf-8", { fatal: true });
// The pattern is a first filter; the round trip in decodePath is what makes the base64 strict (a `=` inside the text passes the pattern if it
// were loosened, and the round trip still refuses it).
const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

function decodePath(text: string): string | undefined {
  if (!B64.test(text) || Buffer.from(text, "base64").toString("base64") !== text) throw new Error("integrity helper: a path is not base64");
  try {
    return STRICT.decode(Buffer.from(text, "base64"));
  } catch {
    return undefined;
  }
}

/**
 * Parse what kiln-integrity.mjs printed. A line this parser does not know, or a missing or wrong END, is a fault of
 * the helper or of docker (a bare Error, which the caller turns into an infrastructure error), never a pass.
 */
export function parseIntegrityOutput(out: Buffer): Listed {
  const lines = out.toString("latin1").split("\n");
  if (lines.pop() !== "") throw new Error("integrity helper: output does not end with a newline");
  const listed: Listed = { entries: [], flagged: [], count: -1, links: new Map(), linkFaults: [] };
  let last: { text: string; type: string } | undefined;
  for (const line of lines) {
    const f = line.split(" ");
    const [kind, path] = f;
    if (kind === "E" && f.length === 6 && /^[fdlo]$/.test(f[2]!) && /^[0-7]{1,5}$/.test(f[3]!) && /^\d+$/.test(f[4]!) && /^\d+$/.test(f[5]!) && path !== undefined) {
      listed.entries.push({ path: decodePath(path), type: f[2]! });
      last = { text: path, type: f[2]! };
    } else if (kind === "T" && f.length === 3 && path !== undefined) {
      const at = decodePath(path);
      decodePath(f[2]!);
      if (last?.text !== path || last.type !== "l") listed.linkFaults.push(`${show(at)}: a symlink target that does not follow its entry`);
      else if (at !== undefined && listed.links.has(at)) listed.linkFaults.push(`${show(at)}: two targets for one symlink`);
      else if (at !== undefined) listed.links.set(at, f[2]!);
    } else if (kind === "X" && f.length === 3 && /^[a-z]+(:[A-Z0-9]+)?$/.test(f[2]!) && path !== undefined) {
      listed.flagged.push({ path: decodePath(path), reason: f[2]! });
    } else if (kind === "END" && f.length === 2 && /^\d+$/.test(path ?? "") && listed.count < 0) {
      listed.count = Number(path);
    } else {
      throw new Error(`integrity helper: unknown output line ${JSON.stringify(line.slice(0, 60))}`);
    }
  }
  if (listed.count !== listed.entries.length || lines.at(-1)?.startsWith("END ") !== true) throw new Error("integrity helper: END is missing or does not match the records");
  return listed;
}

/** A nested node_modules is listed like any directory (only configured dependency_paths are skipped): say how to fix an honest project. */
const depHint = (path: string): string => (path.split("/").includes("node_modules") ? " (a dependency directory? add it to workspace.dependency_paths)" : "");
/** A guardrail-named symlink that the graded tree has, bound, and that still points at that target. */
const keepsGuardedLink = (plan: IntegrityPlan, listed: Listed, path: string, type: string): boolean => {
  const want = plan.guardedLinks.get(path);
  return type === "l" && want !== undefined && listed.links.get(path) === want;
};
/** What the graded tree says about a symlink at `path` against what the checkout has now. */
function judgeLink(plan: IntegrityPlan, listed: Listed, path: string): string | undefined {
  const want = plan.linkTargets.get(path);
  if (want === undefined) return `${show(path)}: a symlink that the graded tree does not have${depHint(path)}`;
  const has = listed.links.get(path);
  if (has === undefined) return `${show(path)}: a symlink whose target the listing does not give`;
  return has === want ? undefined : `${show(path)}: a symlink that points somewhere else than in the graded tree`;
}
const ancestors = (paths: Iterable<string>): Set<string> => {
  const out = new Set<string>();
  for (const p of paths) for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) out.add(p.slice(0, i));
  return out;
};
const inside = (paths: readonly string[], p: string): boolean => paths.some((w) => p === w || p.startsWith(`${w}/`));
/**
 * What a reason code means to a person, appended after the code. `nlink` is the one that an honest project meets: pnpm hard-links a `file:`
 * directory dependency from its source (probed in the verify image with pnpm 10.30: neither `package-import-method=copy` nor a store on
 * another filesystem removes the link), so the source file has two links. The rule stays: a hard link to a guarded file is how a head could
 * keep a write path to it.
 */
export const CAUSE: Readonly<Record<string, string>> = Object.freeze({
  nlink: ' (the file has a second hard link; pnpm makes one for a "file:" directory dependency, so use a "link:" or workspace dependency instead; a hard link to a guarded file is refused whatever made it)',
});

/**
 * The verdict on a listing, as a list of problems (empty = intact). Fails closed: a name that is not UTF-8
 * cannot be matched against the globs, so it is a problem; a path the glob matcher refuses is a problem; a
 * guarded path that /grader does not hold (a file the head or an install added) is a problem whatever its type,
 * a symlink or a device included; a special file or a link made after the export is a problem outside writable
 * paths; and so is any `.git`.
 */
export function judgeListing(listed: Listed, plan: IntegrityPlan): string[] {
  const problems: string[] = [...listed.linkFaults];
  const expectedDirs = plan.sealedDirs.length === 0 ? new Set<string>() : ancestors(plan.expected);
  for (const f of listed.flagged) problems.push(`${show(f.path)}: ${f.reason}${CAUSE[f.reason] ?? ""}`);
  for (const { path, type } of listed.entries) {
    if (path === undefined) {
      problems.push(`${show(path)}: a name that is not valid UTF-8 cannot be compared with the guardrail globs`);
      continue;
    }
    if (plan.absent.has(path)) {
      problems.push(`${show(path)}: a name that is graded as absent (a guardrail symlink out of the repository) exists in the checkout`);
      continue;
    }
    const writable = inside(plan.writablePaths, path);
    let guarded: boolean;
    try {
      guarded = isGuarded(plan.globs, path);
    } catch (e) {
      if (!(e instanceof ContractError)) throw e;
      problems.push(`${show(path)}: a path the guardrail matcher refuses`);
      continue;
    }
    if (guarded && type !== "d" && !plan.expected.has(path) && !keepsGuardedLink(plan, listed, path, type)) problems.push(`${show(path)}: a ${type === "f" ? "file" : type === "l" ? "symlink" : "special file"} that matches a guardrail glob or is a manifest, and the graded version does not have it${depHint(path)}`);
    else if (type === "o" && !writable) problems.push(`${show(path)}: a special file (FIFO, device or socket)`);
    else if (type === "l" && !writable) {
      const bad = judgeLink(plan, listed, path);
      if (bad !== undefined) problems.push(bad);
    }
    const sealed = plan.sealedDirs.find((d) => path.startsWith(`${d}/`));
    if (sealed !== undefined && !(type === "d" ? expectedDirs.has(path) : plan.expected.has(path) || plan.guardedLinks.has(path))) problems.push(`${show(path)}: an entry that the graded tree does not have, in a directory that a guardrail symlink ends at (${show(sealed)})`);
    if (!writable && path.split("/").some((p) => p.toLowerCase() === ".git")) problems.push(`${show(path)}: a .git that the graded tree does not have`);
  }
  problems.push(...missingLinks(plan, listed));
  return problems;
}

/** A link above a dependency or writable path: the engine itself swaps it for a real directory (prepare), so it is not there as a link and that is expected. */
const parentOf = (plan: IntegrityPlan, path: string): boolean => [...plan.writablePaths, ...plan.dependencyPaths].some((w) => w.startsWith(`${path}/`));
const guardedOrFalse = (plan: IntegrityPlan, path: string): boolean => {
  try {
    return isGuarded(plan.globs, path);
  } catch {
    return true;
  }
};

/** A symlink of the graded tree that the checkout no longer has, or that is now something else: it is a change as much as a new one (what a guarded name reads through may be gone). */
function missingLinks(plan: IntegrityPlan, listed: Listed): string[] {
  const types = new Map<string, string>();
  for (const { path, type } of listed.entries) if (path !== undefined) types.set(path, type);
  const out: string[] = [];
  for (const path of plan.linkTargets.keys()) {
    if (inside(plan.writablePaths, path) || inside(plan.dependencyPaths, path) || parentOf(plan, path)) continue;
    const type = types.get(path);
    if (type === undefined) out.push(`${show(path)}: a symlink of the graded tree that is missing`);
    // A guarded name that is now a file, link or special file, or any special file, is a problem of the main loop already: no second line for it.
    else if (type === "d" || (type === "f" && !guardedOrFalse(plan, path))) out.push(`${show(path)}: a symlink of the graded tree that is now a ${type === "d" ? "directory" : "file"}`);
  }
  return out;
}

export interface IntegrityResult {
  ok: boolean;
  /** At most INTEGRITY_LIMITS.maxProblems, for people and logs. */
  problems: string[];
  /** How many there were. */
  total: number;
}

/**
 * Spec 7.4 steps (3) and (6): a helper container with the checkout and `/grader` read-only, no network, and no code
 * of the head, lists the checkout with lstat and compares every file of /grader byte for byte. Then the engine
 * judges the listing (judgeListing). Every kind of doubt about the head is a problem, a timeout or out-of-memory kill of the helper included (below). Doubt about our own helper
 * (a crash, an unknown output, docker) throws: an infrastructure error, never a failed grade.
 */
export async function runIntegrity(ctx: RunCtx, vols: { checkout: string; grader: string }, plan: IntegrityPlan, phase: string, limits: IntegrityLimits = INTEGRITY_LIMITS): Promise<IntegrityResult> {
  const { maxEntries, maxOutputBytes, timeoutMs, maxProblems } = limits;
  const helper = await makeContainer(ctx, `integrity-${phase}`, {
    network: "none", user: `${RUNNER_UID}:${RUNNER_UID}`, workdir: "/", ...(ctx.helperLimits ? { limits: ctx.helperLimits } : {}),
    mounts: [{ type: "volume", source: vols.checkout, target: "/checkout", readonly: true }, { type: "volume", source: vols.grader, target: "/grader", readonly: true }],
    command: ["node", "/opt/kiln/kiln-integrity.mjs", "/checkout", "/grader", String(maxEntries), String(maxOutputBytes), ...plan.dependencyPaths],
  });
  try {
    for (let attempt = 1; ; attempt++) {
      const startedSec = Math.floor(Date.now() / 1000);
      const r = await runDocker(["start", "-a", helper.name], { bin: ctx.bin, timeoutMs, maxOutputBytes: maxOutputBytes + 1024 * 1024 });
      // The rule for a helper that reads the head's tree: its reads are bounded by arguments, so a timeout or a memory kill
      // means the tree has a shape no honest project has: a fail of the head. Treating it as infrastructure would hand an
      // attacker free retries (setup_infra_retries). Only docker's own faults stay infra. The memory kill is recognised by the
      // OOMKilled flag when docker sets it and otherwise by exit 137 without a `kill` event (killedByKernel); the second kind
      // gets KERNEL_KILL_ATTEMPTS tries, because the flag is not given on every host.
      if (r.timedOut) return finish([`the checkout could not be listed within ${timeoutMs / 1000} s: the tree is too large`], maxProblems);
      const flag = (await docker(["inspect", "--format", "{{.State.OOMKilled}}", helper.name], { bin: ctx.bin, timeoutMs: DOCKER_CALL_MS })) === "true";
      if (flag) return finish(["the checkout could not be listed within the helper's memory limit: the tree is too large"], maxProblems);
      if (await killedByKernel(ctx, helper, r.exitCode, startedSec)) {
        if (attempt < KERNEL_KILL_ATTEMPTS) continue;
        return finish([`the helper that lists the checkout was killed by the kernel ${attempt} times (memory): the tree is too large`], maxProblems);
      }
      if (r.exitCode === 20 || r.exitCode === 21) return finish([`the checkout has ${r.exitCode === 20 ? `more than ${maxEntries} entries` : `a listing larger than ${maxOutputBytes} bytes`}`], maxProblems);
      if (r.exitCode !== 0 || r.truncated) throw new Error(`integrity helper failed (exit ${r.exitCode}${r.truncated ? ", output cut" : ""}): ${r.stderr.toString().slice(0, 300)}`);
      return finish(judgeListing(parseIntegrityOutput(r.stdout), plan), maxProblems);
    }
  } finally {
    await removeContainer(ctx, helper).catch(() => {});
  }
}

function finish(problems: string[], max: number): IntegrityResult {
  return { ok: problems.length === 0, problems: problems.slice(0, max), total: problems.length };
}
