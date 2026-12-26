import type { DoctorInput } from "./doctor.ts";
import { runDoctor } from "./doctor.ts";
import type { GithubClient, GithubResponse } from "./github.ts";
import { loadGuardrailPaths } from "../guardrails/kit.ts";
import type { TreeSource } from "../guardrails/tree-source.ts";
import type { Finding, Report } from "./types.ts";

export const TOKEN = `ghs_${"a1B2c3D4e5".repeat(4)}`;
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const REPO = "acme/app";

export const CLEAN_WORKFLOW = `name: CI
on:
  pull_request:
  push:
jobs:
  test:
    name: ci/test
    if: github.actor != 'nobody'
    runs-on: ubuntu-latest
    steps:
      - run: make test
`;

export function projectYaml(o: { checks?: string[]; remote?: string } = {}): string {
  const checks = (o.checks ?? ["ci/test"]).map((c) => JSON.stringify(c)).join(", ");
  return `kiln: 1
id: app
repo: { path: /work/app, remote: ${o.remote ?? `github.com/${REPO}`}, base_branch: main }
commands:
  setup_install: make -f Makefile setup-install
  setup_generate: make -f Makefile setup-generate
  start: make -f Makefile start
  healthcheck: make -f Makefile healthcheck
  verify: scripts/verify
workspace:
  ports: { app: 3000 }
  required_checks: [${checks}]
  writable_paths: [coverage]
agents:
  implement: { runtime: codex, model: gpt-5.1-codex }
  evaluate: { runtime: claude, model: claude-sonnet-4-5 }
`;
}

export const json = (status: number, body?: unknown): GithubResponse => ({ status, body });
const b64 = (s: string) => Buffer.from(s).toString("base64");

export type Routes = Record<string, GithubResponse | (() => GithubResponse)>;

/** Routes are exact paths. An unlisted path answers 404 and is recorded. */
/** The files of the base commit that the fixture project has: what `commands.verify` runs. */
export const BASE_FILES: Record<string, string> = { "scripts/verify": "#!/bin/sh\nexit 0\n", "package.json": "{}\n" };
const oidOf = (i: number): string => i.toString(16).padStart(40, "0");

/** Routes for the tree and the blobs of a base commit with these files (GitHub's git data API). */
export function treeRoutes(files: Record<string, string>): Routes {
  const names = Object.keys(files);
  const r: Routes = {
    [`/repos/${REPO}/git/trees/${SHA}?recursive=1`]: json(200, { sha: SHA, truncated: false, tree: names.map((path, i) => ({ path, mode: "100644", type: "blob", sha: oidOf(i + 1) })) }),
  };
  names.forEach((n, i) => {
    const text = files[n] as string;
    r[`/repos/${REPO}/git/blobs/${oidOf(i + 1)}`] = json(200, { encoding: "base64", size: Buffer.byteLength(text), content: b64(text) });
  });
  return r;
}

export function cleanRoutes(workflows: Record<string, string> = { "ci.yml": CLEAN_WORKFLOW }, files: Record<string, string> = BASE_FILES): Routes {
  const r: Routes = {
    "/user": json(403, { message: "Resource not accessible by integration" }),
    "/installation/repositories?per_page=100": json(200, { total_count: 1, repositories: [{ full_name: REPO }] }),
    [`/repos/${REPO}/branches/main`]: json(200, { commit: { sha: SHA } }),
    [`/repos/${REPO}/commits/${SHA}/check-runs?per_page=100`]: json(200, { total_count: 0, check_runs: [] }),
    [`/repos/${REPO}/contents/.github/workflows?ref=${SHA}`]: json(200, Object.keys(workflows).map((name) => ({ name, type: "file" }))),
  };
  Object.assign(r, treeRoutes(files));
  for (const [name, text] of Object.entries(workflows)) {
    r[`/repos/${REPO}/contents/.github/workflows/${name}?ref=${SHA}`] = json(200, { type: "file", encoding: "base64", content: b64(text) });
  }
  return r;
}

export function fakeClient(routes: Routes): GithubClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async get(path: string): Promise<GithubResponse> {
      calls.push(path);
      const r = routes[path];
      if (r === undefined) return json(404, { message: "Not Found" });
      return typeof r === "function" ? r() : r;
    },
  };
}

export async function doctor(over: Partial<DoctorInput> & { routes?: Routes } = {}): Promise<Report> {
  const { routes, ...rest } = over;
  return await runDoctor({
    projectYaml: projectYaml(),
    guardrailGlobs: await loadGuardrailPaths(),
    token: TOKEN,
    client: fakeClient(routes ?? cleanRoutes()),
    localWorkflows: undefined,
    localRepo: async () => ({ source: memorySource(BASE_FILES), sha: undefined, note: undefined }),
    requireToken: true, env: { ANTHROPIC_API_KEY: "k-0123456789" },
    ...rest,
  });
}

export const codes = (r: Report, level?: Finding["level"]): string[] => r.findings.filter((f) => level === undefined || f.level === level).map((f) => f.code);

/** A workflow with the given `on:` block (already indented under `on:`) and a job named ci/test. */
export function wf(on: string, jobExtra = ""): string {
  return `name: CI\non:\n${on}\njobs:\n  test:\n    name: ci/test\n    runs-on: ubuntu-latest\n${jobExtra}    steps:\n      - run: make test\n`;
}

export function memorySource(files: Record<string, string>): TreeSource {
  return {
    async list() {
      return Object.keys(files).map((path) => ({ path, kind: "file" as const }));
    },
    async read(path) {
      const t = files[path];
      return t === undefined ? undefined : Buffer.from(t);
    },
  };
}
