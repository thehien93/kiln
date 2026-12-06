import { AGENT_INSTRUCTION_GLOBS, checkImports, compileGlobSet, matchGuardrail } from "../guardrails/index.ts";
import type { GlobSet, ImportViolation, TreeSource } from "../guardrails/index.ts";

/** What the scan needs from the runner: commands run in it. Output is untrusted. */
export type Box = {
  run(args: readonly string[], opts?: { env?: Record<string, string>; stdin?: string | Buffer; timeoutMs?: number; cwd?: string; maxOutputBytes?: number }): Promise<{ exitCode: number | null; stdout: Buffer; stderr: Buffer }>;
};

export type ScanReport = {
  restored: string[];
  removed: string[];
  /** `@path` imports that reach an unguarded file, and guarded paths that cannot be judged (spec 7.4 rule 2e). */
  violations: ImportViolation[];
};

const INSTRUCTION = compileGlobSet(AGENT_INSTRUCTION_GLOBS);
const MAX_LISTING = 64 * 1024 * 1024;
const MARKDOWN = /\.(md|mdc|markdown)$/i;

type Found = { type: string; path: string };

function guarded(path: string): boolean {
  try {
    return matchGuardrail(INSTRUCTION, path) !== undefined || matchGuardrail(INSTRUCTION, `${path}/x`) !== undefined;
  } catch {
    return true; // a path the matcher cannot judge is never treated as unguarded
  }
}

/** `find` without git: every entry of the workspace except `.git`, as `<type> <path>` records. */
async function list(box: Box, dir: string): Promise<Found[]> {
  const r = await box.run(["find", dir, "-path", `${dir}/.git`, "-prune", "-o", "-printf", "%y %P\\0"], { maxOutputBytes: MAX_LISTING, timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw new Error(`workspace listing failed (exit ${r.exitCode})`);
  return r.stdout.toString("utf8").split("\0").filter((x) => x !== "").map((rec) => ({ type: rec.slice(0, 1), path: rec.slice(2) })).filter((f) => f.path !== "");
}

async function put(box: Box, dir: string, path: string, content: Buffer): Promise<void> {
  const script = 'rm -rf -- "$1" && mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
  const r = await box.run(["sh", "-c", script, "sh", `${dir}/${path}`], { stdin: content });
  if (r.exitCode !== 0) throw new Error(`could not restore ${path}`);
}

async function drop(box: Box, dir: string, path: string): Promise<void> {
  const r = await box.run(["rm", "-rf", "--", `${dir}/${path}`]);
  if (r.exitCode !== 0) throw new Error(`could not remove ${path}`);
}

async function same(box: Box, dir: string, path: string, want: Buffer): Promise<boolean> {
  const r = await box.run(["cat", "--", `${dir}/${path}`], { maxOutputBytes: want.length + 1 });
  return r.exitCode === 0 && !(r as { truncated?: boolean }).truncated && Buffer.compare(r.stdout, want) === 0;
}

/** `.git` must be a real directory, and the repo config must not move the work tree (spec 7.4 rule 2e). */
export async function checkGitDir(box: Box, dir: string): Promise<string | undefined> {
  const isDir = await box.run(["test", "-d", `${dir}/.git`]);
  const isLink = await box.run(["test", "-L", `${dir}/.git`]);
  if (isDir.exitCode !== 0 || isLink.exitCode === 0) return ".git is not a real directory";
  const cfg = await box.run(["git", `--git-dir=${dir}/.git`, "config", "--local", "--get-regexp", "^core\\.(worktree|bare)$"], { env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (cfg.exitCode === 0 && /core\.worktree/i.test(cfg.stdout.toString("utf8"))) return "the repo config sets core.worktree";
  return undefined;
}

/**
 * Rule 2e: put every instruction file of the workspace back to the content it has at the SHA the run was
 * assigned, and remove the ones that SHA does not have. The workspace is listed with `find` inside the runner,
 * never with git (its config and index are code-PR-controlled), and the wanted content comes from `engine.git`.
 * Then every `@path` import of a guarded Markdown file is checked against what the workspace holds now.
 */
export async function restoreInstructionFiles(box: Box, dir: string, tree: TreeSource, guard: GlobSet): Promise<ScanReport> {
  const found = await list(box, dir);
  const present = new Map(found.map((f) => [f.path, f.type]));
  const want = new Map<string, Buffer>();
  for (const e of await tree.list()) {
    if (e.kind !== "file" || e.invalidName === true || !guarded(e.path)) continue;
    const buf = await tree.read(e.path);
    if (buf !== undefined) want.set(e.path, buf);
  }
  const restored: string[] = [];
  const removed: string[] = [];
  const violations: ImportViolation[] = [];
  for (const f of found) {
    if (!guarded(f.path) || f.type === "d" || want.has(f.path)) continue;
    if (f.path.includes("�")) violations.push({ file: f.path, target: "(name is not valid UTF-8)", reason: "bad_name" });
    await drop(box, dir, f.path);
    removed.push(f.path);
    present.delete(f.path);
  }
  for (const [path, content] of want) {
    if (present.get(path) === "f" && (await same(box, dir, path, content))) continue;
    await put(box, dir, path, content);
    restored.push(path);
    present.set(path, "f");
  }
  const lower = new Set([...present.keys()].map((p) => p.toLowerCase()));
  for (const [path, content] of want) {
    if (matchGuardrail(guard, path) === undefined || !MARKDOWN.test(path)) continue;
    violations.push(...checkImports(path, content.toString("utf8"), guard, (p) => lower.has(p.toLowerCase())));
  }
  return { restored: restored.sort(), removed: removed.sort(), violations };
}
