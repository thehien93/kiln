import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectRepos } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { commitFiles, entry } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";

/** Test fixture: a small project made from kit/templates, committed into a real engine.git. Not used by production code. */
const TEMPLATES = new URL("../../../kit/templates/", import.meta.url).pathname;
const FILLED = [".kiln/project.yaml", "AGENTS.md", "ARCHITECTURE.md", "docs/runbooks/testing.md"];
const OK = ["node", "-e", "process.exit(0)"];

export interface Fixture {
  dir: string;
  project: ProjectGit;
  sha: string;
  /** Commit another tree on top, with the same kit, and return its sha. */
  commit: (files?: FixtureFiles, checks?: Record<string, unknown>) => Promise<string>;
  /** Commit symlinks at the top of the fixture's tree whose target is raw bytes (not UTF-8, NUL, very long, or empty): git plumbing, so git is not asked to check them. */
  commitLinks: (links: Record<string, Buffer | string>) => string;
  cleanup: () => Promise<void>;
}
/** path -> text, or [mode, text] (mode "100755" for an executable). null removes a template file. */
export type FixtureFiles = Record<string, string | [string, string] | null>;

export function passingChecks(): Record<string, unknown> {
  const tier = { commands: [OK] };
  return { version: 1, tiers: { V1: tier, V2: tier, V3: tier, V4: tier }, dependency_paths: ["node_modules"], env_passthrough: [] };
}

function walk(dir: string, prefix: string, out: Map<string, [string, string]>): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
    if (e.isDirectory()) walk(join(dir, e.name), rel, out);
    else out.set(rel, [statSync(join(dir, e.name)).mode & 0o100 ? "100755" : "100644", readFileSync(join(dir, e.name), "utf8")]);
  }
}

function setPath(tree: Files, path: string, value: Files[string]): void {
  const parts = path.split("/");
  let node = tree;
  for (const p of parts.slice(0, -1)) {
    if (typeof node[p] !== "object" || Array.isArray(node[p])) node[p] = {};
    node = node[p] as Files;
  }
  node[parts.at(-1)!] = value;
}

/** The kit templates, configured like engine/test/kit does, with `extra` added or (null) removed. */
export function kitTree(extra: FixtureFiles = {}, checks: Record<string, unknown> = passingChecks()): Files {
  const all = new Map<string, [string, string]>();
  walk(TEMPLATES, "", all);
  for (const f of FILLED) all.set(f, [all.get(f)![0], all.get(f)![1].replace(/REPLACE-[A-Za-z0-9-]*|replace-me/g, "filled-in")]);
  all.set(".kiln/checks.json", ["100644", JSON.stringify(checks)]);
  all.set("Makefile", ["100644", `${all.get("Makefile")![1]}\nINSTALL_CMD = true\nGENERATE_CMD = true\n`]);
  // Kiln runs Node projects only (issue #212): a fixture repo has a root manifest unless a test removes it with null.
  all.set("package.json", ["100644", "{\"name\":\"fixture\",\"private\":true}\n"]);
  for (const [path, v] of Object.entries(extra)) {
    if (v === null) all.delete(path);
    else all.set(path, typeof v === "string" ? ["100644", v] : v);
  }
  const tree: Files = {};
  for (const [path, [mode, text]] of all) setPath(tree, path, mode === "100644" ? text : entry(mode, text));
  return tree;
}

export async function buildFixture(extra: FixtureFiles = {}, checks?: Record<string, unknown>): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-vfix-"));
  const project = await createProjectRepos(dir);
  let n = 0;
  const commit = async (files: FixtureFiles = {}, c?: Record<string, unknown>): Promise<string> =>
    await commitFiles(project.engineGit, kitTree({ ...extra, ...files }, c ?? checks), { branch: "main", date: `2026-01-01T00:00:${String(n++).padStart(2, "0")}Z` });
  const sha = await commit();
  const commitLinks = (links: Record<string, Buffer | string>): string => {
    const git = (args: string[], input?: Buffer | string): string => execFileSync("git", ["--git-dir", project.engineGit, ...args], { encoding: "utf8", input }).trim();
    const names = new Set(Object.keys(links));
    const kept = git(["ls-tree", sha]).split("\n").filter((l) => !names.has(l.slice(l.indexOf("\t") + 1)));
    const added = Object.entries(links).map(([name, target]) => `120000 blob ${git(["hash-object", "-w", "--stdin"], target)}\t${name}`);
    const root = git(["mktree"], `${[...kept, ...added].join("\n")}\n`);
    return git(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", root, "-p", sha, "-m", "raw links"]);
  };
  return { dir, project, sha, commit, commitLinks, cleanup: async () => { await rm(dir, { recursive: true, force: true }); } };
}
