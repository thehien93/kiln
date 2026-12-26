import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PartsInput } from "../cli/start.ts";
import { gitBaseReader } from "../context/index.ts";
import { APP_LOGIN_ENV } from "../doctor/app-login.ts";
import { createGithubClient } from "../doctor/index.ts";
import { createRateGate } from "../doctor/github.ts";
import type { GithubWriteClient, RateGate } from "../doctor/github.ts";
import { createProjectRepos, fetchBase } from "../git/index.ts";
import { KIT_DIR } from "../guardrails/index.ts";
import { readinessFromConfig } from "../intake/index.ts";
import { createPrClient } from "../pr/index.ts";
import type { TokenProvider } from "../publish/index.ts";
import { fencedStore, lockedWrite } from "../run/fenced-store.ts";
import { sweepStaleGraderRefs } from "../run/grader-sweep.ts";
import { recoverCrashed, recoverEngine } from "../run/recovery.ts";
import { scannerFor } from "../run/runtime.ts";
import { createGithubIssuesAdapter } from "../tracker/index.ts";
import { cleanText } from "../state/clean.ts";
import { sweepQuarantine } from "../transfer/index.ts";
import { redactorOf } from "./parts.ts";
import type { Externals } from "./parts.ts";
import { appEnvOf, tokenProviders } from "./tokens.ts";

/** `KILN_GITHUB_APP_LOGIN` is the login the App's token acts as (`<slug>[bot]`): its comments, closes and pull requests are the engine's own. */
export { APP_LOGIN_ENV };

/** A GitHub client whose token is read again for each call: installation tokens last an hour, a `kiln start` lasts days. */
function renewing(provider: TokenProvider, gate: RateGate, net: typeof fetch): GithubWriteClient {
  let current: { token: string; client: GithubWriteClient } | undefined;
  const client = async (): Promise<GithubWriteClient> => {
    const { token } = await provider.getToken();
    if (current === undefined || current.token !== token) current = { token, client: createGithubClient({ token, gate, fetch: net }) };
    return current.client;
  };
  return { get: async (path: string) => (await client()).get(path), send: async (m: Parameters<GithubWriteClient["send"]>[0], path: string, body?: unknown) => (await client()).send(m, path, body) };
}

/** The secrets of the process by name: the values of every variable whose name says it is one. */
export const secretsOf = (env: PartsInput["env"]): string[] => Object.entries(env).filter(([k, v]) => /KEY|TOKEN|SECRET/i.test(k) && typeof v === "string" && v !== "").map(([, v]) => v as string);

function trackerConfig(i: GithubInput): { readyLabels: readonly string[]; states: { claimed: string; review: string; blocked: string; done?: string } } {
  const t = i.project.tracker;
  const labels = t?.query?.["labels"];
  const s = t?.states;
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string")) throw new Error("project.yaml: tracker.query.labels must be a list of label names for `kiln start`");
  if (s === undefined || typeof s["claimed"] !== "string" || typeof s["review"] !== "string" || typeof s["blocked"] !== "string") throw new Error("project.yaml: tracker.states needs claimed, review and blocked");
  return { readyLabels: labels as string[], states: { claimed: s["claimed"], review: s["review"], blocked: s["blocked"], ...(typeof s["done"] === "string" ? { done: s["done"] } : {}) } };
}

/** What the GitHub clients are made from: the project, the environment of the process, the remote and the network. */
export type GithubInput = Pick<PartsInput, "project" | "env" | "remoteUrl" | "clock" | "fetch">;

/** The GitHub side of the engine, built once from the environment: the tracker, the pull request client and the two token providers. `kiln start` and `kiln resume` build it the same way. */
export function githubFromEnv(i: GithubInput): { tracker: ReturnType<typeof createGithubIssuesAdapter>; prs: ReturnType<typeof createPrClient>; providers: ReturnType<typeof tokenProviders>; login: string } {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(i.remoteUrl);
  if (m === null) throw new Error("kiln works on a GitHub repository: the project's repo.remote is not one");
  const app = appEnvOf(i.env);
  const login = i.env[APP_LOGIN_ENV];
  if (app === undefined || login === undefined || login === "") throw new Error(`set KILN_GITHUB_APP_ID, KILN_GITHUB_APP_KEY_FILE, KILN_GITHUB_INSTALLATION_ID and ${APP_LOGIN_ENV}`);
  const [owner, repo] = [m[1]!, m[2]!];
  const gate = createRateGate(); // one for every GitHub client of this engine, the token requests too: a rate limit holds them all
  const providers = tokenProviders({ app, repository: `${owner}/${repo}`, clock: i.clock, fetch: i.fetch, gate });
  const cfg = trackerConfig(i);
  const tracker = createGithubIssuesAdapter({ api: renewing(providers.tracker, gate, i.fetch), owner, repo, engineLogin: login, ...cfg });
  const prs = createPrClient({ github: renewing(providers.publish, gate, i.fetch), repo: `${owner}/${repo}`, engineLogins: [login], baseBranch: i.project.repo.base_branch });
  return { tracker, prs, providers, login };
}

/** Everything `kiln start` takes from outside: GitHub (two tokens, two purposes), the engine repository, the readiness model. Needs a GitHub remote. */
export async function externalsFromEnv(i: PartsInput, kitDir: string = KIT_DIR): Promise<Externals> {
  const { tracker, prs, providers, login } = githubFromEnv(i);
  const git = await createProjectRepos(join(i.home, "projects", i.project.id, "repos"));
  const base = i.project.repo.base_branch;
  const fetch = async (): Promise<void> => { await fetchBase(git, { url: i.repo, base }); };
  const tmpDir = join(i.home, "tmp");
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const secrets = secretsOf(i.env);
  const redact = redactorOf(secrets);
  const evaluate = i.project.agents.evaluate;
  return {
    tracker, prs, gitDir: git.engineGit, fetchBase: fetch, baseSha: async () => await fetchBase(git, { url: i.repo, base }), secrets,
    readiness: readinessFromConfig(evaluate, i.env, i.fetch), modelName: evaluate?.model ?? "", engineLogin: login,
    startup: async (lock) => {
      const baseSha = await fetchBase(git, { url: i.repo, base });
      const scanner = await scannerFor(kitDir, await gitBaseReader(git.engineGit, baseSha));
      await sweepQuarantine(git, { tmpDir });
      // No task of this engine runs yet, so only a live lease, an open run or a held slot keeps a grader ref (the engine has no "own" task).
      await sweepStaleGraderRefs({ store: i.store, git, projectId: i.project.id, ownTask: "", baseBranch: base, notify: (line) => i.rep.event("grader.sweep", cleanText(line, redact, 300)) });
      const store = fencedStore(i.store, lockedWrite(i.store, lock.lock));
      // `recoverEngine` is what `kiln run` calls: besides the recovery it writes `run.recovered` for each task, which the loop of that task reads (a crashed run counts as infra once).
      const swept = await recoverEngine({
        store, agentEnv: Object.fromEntries(secrets.map((v, n) => [`SECRET_${n}`, v])),
        startup: async () => await recoverCrashed({
          project: git, store, clock: i.clock, tmpDir, home: i.home, redact,
          ...(i.dockerBin === undefined ? {} : { slotBin: i.dockerBin }),
          pushFor: () => ({ remoteUrl: i.remoteUrl, base: baseSha, scanner, tokenProvider: providers.publish }),
        }),
      });
      for (const f of swept.failed) i.rep.event("sweep.failed", cleanText(`could not remove the left-over folder ${f.dir}: ${f.error}`, redact, 300));
      return swept;
    },
  };
}
