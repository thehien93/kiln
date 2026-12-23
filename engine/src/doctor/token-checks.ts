import { isTokenShape } from "../publish/auth-env.ts";
import { safePath } from "../publish/errors.ts";
import { encodeRef, GithubError } from "./github.ts";
import type { GithubClient } from "./github.ts";
import { readBranchSha, readCheckRuns, readInstallationRepos, readProtectionContexts } from "./shapes.ts";
import type { Finding } from "./types.ts";

const err = (code: Finding["code"], message: string): Finding => ({ level: "error", code, message });

export type TokenResult = { findings: Finding[]; baseSha?: string };

function unreachable(e: unknown): Finding {
  return err("github_unreachable", e instanceof GithubError ? e.message : "GitHub could not be asked");
}

/**
 * Spec 7.2: the engine's identity must be a GitHub App installation token for exactly this repository. The proof
 * has three independent parts, each its own finding, and anything unproven is an error (fail closed):
 *  1. the prefix is `ghs_` (a PAT starts `ghp_`, `github_pat_`, `gho_`, `ghu_`);
 *  2. `GET /user` does not answer 200 (it does for a user token, and not for an installation token);
 *  3. `GET /installation/repositories`, which only an installation token can call, answers 200 with exactly this repo.
 * Then the base head is read and `check-runs` on it must be readable (spec 7.2: 401/403 there is infra, never "pending").
 */
export async function checkToken(client: GithubClient, token: string, repo: string, base: string): Promise<TokenResult> {
  const findings: Finding[] = [];
  if (!isTokenShape(token)) return { findings: [err("token_shape", "the token has an unexpected shape")] };
  if (!token.startsWith("ghs_")) {
    findings.push(err("token_not_installation", "the token is not a GitHub App installation token (it does not start with ghs_): a maintainer's PAT is not allowed"));
  }
  try {
    const user = await client.get("/user");
    if (user.status === 401) return { findings: [...findings, err("token_rejected", "GitHub rejected the token (401)")] };
    if (user.status === 200) findings.push(err("token_is_user", "the token acts as a user account (GET /user answered 200): a maintainer's PAT is not allowed"));

    const inst = await client.get("/installation/repositories?per_page=100");
    const repos = inst.status === 200 ? readInstallationRepos(inst.body) : undefined;
    if (repos === undefined) {
      findings.push(err("token_unproven", `GET /installation/repositories did not prove an installation token (status ${inst.status})`));
    } else if (repos.length !== 1 || repos[0]?.toLowerCase() !== repo.toLowerCase()) {
      findings.push(err("token_repo_scope", `the installation must reach exactly ${repo}, it reaches ${repos.length} repositories`));
    }

    const branch = await client.get(`/repos/${repo}/branches/${encodeRef(base)}`);
    const sha = branch.status === 200 ? readBranchSha(branch.body) : undefined;
    if (sha === undefined) return { findings: [...findings, err("base_unreadable", `the head of ${safePath(base)} could not be read (status ${branch.status})`)] };

    const runs = await client.get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
    if (runs.status !== 200) {
      findings.push(err("checks_unreadable", `the token cannot read check-runs on the head of ${safePath(base)} (status ${runs.status})`));
    } else if (readCheckRuns(runs.body) === undefined) {
      findings.push(err("checks_malformed", "the check-runs answer has an unexpected shape"));
    }
    return { findings, baseSha: sha };
  } catch (e) {
    return { findings: [...findings, unreachable(e)] };
  }
}

/** Spec 2: compare `required_checks` with branch protection when the token may read it. Not being able to read it is a note, not an error. */
export async function checkProtection(client: GithubClient, repo: string, base: string, required: readonly string[]): Promise<Finding[]> {
  try {
    const res = await client.get(`/repos/${repo}/branches/${encodeRef(base)}/protection/required_status_checks`);
    if (res.status !== 200) {
      return [{ level: "info", code: "protection_unverified", message: `branch protection was not compared with required_checks (status ${res.status})` }];
    }
    const contexts = readProtectionContexts(res.body);
    if (contexts === undefined) return [{ level: "info", code: "protection_unverified", message: "branch protection answered with an unexpected shape" }];
    const missing = required.filter((c) => !contexts.includes(c));
    const extra = contexts.filter((c) => !required.includes(c));
    const out: Finding[] = [];
    if (missing.length > 0) out.push({ level: "warn", code: "protection_mismatch", message: `required_checks not required by branch protection: ${missing.map(safePath).join(", ")}` });
    if (extra.length > 0) out.push({ level: "warn", code: "protection_mismatch", message: `branch protection requires checks the engine does not wait for: ${extra.map(safePath).join(", ")}` });
    return out;
  } catch (e) {
    return [unreachable(e)];
  }
}
