import { GithubError, encodeRef } from "../doctor/github.ts";
import { GitError, assertBaseBranch, assertRefName } from "../git/index.ts";
import type { GithubMethod, GithubResponse, GithubWriteClient } from "../doctor/github.ts";
import { PrError } from "./errors.ts";
import { MAX_LIST, assertRepo, isSha, parsePull, parsePullList } from "./shapes.ts";
import type { PullRequest } from "./shapes.ts";
import { COMMENT_PAGE_BOUND, MAX_PAGE_NUMBER, REVIEWS_PER_PAGE, lastPageOf, parseReviewComments, parseReviews } from "./reviews.ts";
import type { GhReview, GhReviewComment } from "./reviews.ts";

export type { PullRequest } from "./shapes.ts";

const MAX_COMMENT_CHARS = 60_000;
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 65_000;

/** `kiln/<one component>`, checked with the git layer's own ref rules. Made by `taskBranch()` in `engine/src/git/`. */
export function assertTaskBranch(v: unknown): string {
  try {
    const name = assertRefName(v, "branch");
    if (!/^kiln\/[^/]+$/.test(name)) throw new PrError("BAD_ARGUMENT", "branch must be kiln/<task branch>");
    return name;
  } catch (e) {
    if (e instanceof GitError) throw new PrError("BAD_ARGUMENT", "branch must be kiln/<task branch>");
    throw e;
  }
}

declare const ownedBrand: unique symbol;
/**
 * A PR that passed the ownership check (`PrClient.own`): this repository is its head and base, its head branch is
 * the task's, its base is the project's base branch, and the engine opened it. Only `own` makes one; `close`, `comment` and `markReady` take nothing else.
 */
export type OwnedPr = PullRequest & { readonly [ownedBrand]: true };

export interface PrClient {
  readonly repo: string;
  /** The logins the engine's own token acts as (`<app>[bot]`). */
  readonly engineLogins: readonly string[];
  /** The project's base branch: the only base an engine PR has. */
  readonly baseBranch: string;
  /** The ownership check. Throws NOT_OWNED for a fork's PR, another branch, or a PR a person opened: no request is made. */
  own(pr: PullRequest, branch: string): OwnedPr;
  /** Pull requests in every state whose head branch is `branch` of THIS repository and whose base is this repository. */
  listByBranch(branch: string): Promise<PullRequest[]>;
  /** Creates a draft PR. A PrError OUTCOME_UNKNOWN means it may exist: list before doing anything else. Never retried here. */
  createDraft(input: { branch: string; base: string; title: string; body: string }): Promise<PullRequest>;
  /** Marks a draft ready for review. Does nothing when it already is. Needs GraphQL (REST cannot do it). */
  markReady(pr: OwnedPr): Promise<void>;
  comment(pr: OwnedPr, text: string): Promise<void>;
  /**
   * Posts `text` unless a comment that one of the engine's own logins wrote already contains `marker` (a stranger can write
   * the marker text, so the author counts). Reads the comments first, so it also closes the window of a crash between a
   * comment and the engine's own record of it. More comments than the page bound: PrError BAD_ANSWER, nothing is posted.
   */
  commentOnce(pr: OwnedPr, marker: string, text: string): Promise<{ posted: boolean }>;
  /** Closes without merging. */
  close(pr: OwnedPr): Promise<void>;
  read(number: number): Promise<PullRequest>;
  /** The head SHA of `branch` on GitHub, or undefined when the branch does not exist. */
  branchHead(branch: string): Promise<string | undefined>;
  /** Every review of the PR over REST (all pages, never `reviewDecision`). More pages than the bound: BAD_ANSWER, no review is guessed. */
  /** One page (oldest first) of the reviews, and the number of the last page (from the `Link` header; `page` when there is none). */
  reviewPage(pr: OwnedPr, page: number): Promise<{ reviews: GhReview[]; last: number }>;
  /** One review as it is now (a dismissed or edited one differs from the list the engine read earlier); undefined when it is gone. */
  review(pr: OwnedPr, reviewId: number): Promise<GhReview | undefined>;
  /** The line comments that belong to one review, all pages. A reply of somebody else lives in that person's own review, not here. */
  reviewComments(pr: OwnedPr, reviewId: number): Promise<GhReviewComment[]>;
  /** Write, maintain or admin access NOW. A login that is not a collaborator is false; any other failure throws: "not known". */
  canWrite(login: string): Promise<boolean>;
}

/** What each status means. 401 and 403 stay infrastructure: the answer carries no header here to tell a rate limit from a refusal, so they get the bounded retry. */
function failure(res: GithubResponse, write: boolean): PrError {
  const s = res.status;
  if (s >= 500) return new PrError(write ? "OUTCOME_UNKNOWN" : "GITHUB_UNAVAILABLE", `GitHub answered ${s}`, s);
  if (s === 401 || s === 403 || s === 429) return new PrError("GITHUB_UNAVAILABLE", `GitHub answered ${s}`, s);
  return new PrError("GITHUB_REFUSED", `GitHub answered ${s}`, s);
}

export function createPrClient(opts: { github: GithubWriteClient; repo: string; engineLogins: readonly string[]; baseBranch: string }): PrClient {
  const repo = assertRepo(opts.repo);
  if (opts.engineLogins.length === 0 || !opts.engineLogins.every((l) => l.length > 0 && l.length <= 100)) throw new PrError("BAD_ARGUMENT", "engineLogins must name the engine's own account");
  const engineLogins = [...opts.engineLogins];
  let baseBranch: string;
  try {
    baseBranch = assertBaseBranch(opts.baseBranch);
  } catch (e) {
    if (e instanceof GitError) throw new PrError("BAD_ARGUMENT", "baseBranch is not a valid base branch");
    throw e;
  }
  // Runtime proof of the type brand: a forged object is not in this set.
  const issued = new WeakSet<object>();
  const requireOwned = (pr: OwnedPr): void => {
    if (!issued.has(pr)) throw new PrError("NOT_OWNED", "the pull request did not pass the ownership check");
  };
  const gh = opts.github;
  const [owner] = repo.split("/") as [string];

  async function read(path: string): Promise<GithubResponse> {
    try {
      return await gh.get(path);
    } catch (e) {
      if (e instanceof GithubError) throw new PrError("GITHUB_UNAVAILABLE", `GitHub gave no usable answer (${e.code})`);
      throw e;
    }
  }

  async function write(method: GithubMethod, path: string, body: unknown): Promise<GithubResponse> {
    try {
      return await gh.send(method, path, body);
    } catch (e) {
      if (!(e instanceof GithubError)) throw e;
      if (e.outcomeUnknown) throw new PrError("OUTCOME_UNKNOWN", `the write may have been applied (${e.code})`);
      throw new PrError("GITHUB_UNAVAILABLE", `the write was not sent (${e.code})`);
    }
  }

  /** A 2xx answer to a write that we cannot read does not tell us the write failed. */
  function afterWrite<T>(parse: () => T): T {
    try {
      return parse();
    } catch (e) {
      if (e instanceof PrError && e.code === "BAD_ANSWER") throw new PrError("OUTCOME_UNKNOWN", "the write was answered with something unreadable");
      throw e;
    }
  }

  return {
    repo,
    engineLogins,
    baseBranch,
    own(pr, branch) {
      assertTaskBranch(branch);
      const mine = pr.headRepo === repo && pr.baseRepo === repo && pr.headRef === branch && pr.baseRef === baseBranch && pr.author !== null && engineLogins.includes(pr.author);
      if (!mine) throw new PrError("NOT_OWNED", `pull request ${pr.number} is not the engine's pull request for this branch`);
      const owned = Object.freeze({ ...pr }) as OwnedPr;
      issued.add(owned);
      return owned;
    },
    async listByBranch(branch) {
      assertTaskBranch(branch);
      const head = encodeURIComponent(`${owner}:${branch}`);
      const res = await read(`/repos/${repo}/pulls?head=${head}&state=all&per_page=${MAX_LIST}`);
      if (res.status !== 200) throw failure(res, false);
      // The `head` filter is a hint: a fork's PR with the same branch name is dropped here, by repository.
      return parsePullList(res.body).filter((p) => p.headRepo === repo && p.headRef === branch && p.baseRepo === repo);
    },
    async createDraft(input) {
      assertTaskBranch(input.branch);
      if (input.title.length === 0 || input.title.length > MAX_TITLE_CHARS) throw new PrError("BAD_ARGUMENT", "title is empty or too long");
      if (input.body.length > MAX_BODY_CHARS) throw new PrError("BAD_ARGUMENT", "body is too long");
      const res = await write("POST", `/repos/${repo}/pulls`, { title: input.title, head: input.branch, base: input.base, body: input.body, draft: true });
      if (res.status !== 201) throw failure(res, true);
      return afterWrite(() => parsePull(res.body));
    },
    async markReady(pr) {
      requireOwned(pr);
      if (!pr.draft) return;
      const query = "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{isDraft}}}";
      const res = await write("POST", "/graphql", { query, variables: { id: pr.nodeId } });
      if (res.status !== 200) throw failure(res, true);
      afterWrite(() => {
        const data = (res.body as { data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft?: unknown } } } } | null)?.data;
        if (data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) throw new PrError("BAD_ANSWER", "not marked ready");
      });
    },
    async comment(pr, text) {
      requireOwned(pr);
      const number = pr.number;
      if (text.length === 0 || text.length > MAX_COMMENT_CHARS) throw new PrError("BAD_ARGUMENT", "comment is empty or too long");
      const res = await write("POST", `/repos/${repo}/issues/${number}/comments`, { body: text });
      if (res.status !== 201) throw failure(res, true);
    },
    async commentOnce(pr, marker, text) {
      requireOwned(pr);
      const number = pr.number;
      if (!/^<!-- kiln:[a-z-]+ [A-Za-z0-9._#@:-]{1,80} -->$/.test(marker)) throw new PrError("BAD_ARGUMENT", "the comment marker is not of the form `<!-- kiln:name id -->`");
      // Newest first: the marker of a reply is among the newest comments, and a stranger who fills the PR with comments cannot stop the reply.
      // Beyond COMMENT_PAGE_BOUND pages the marker is not looked for any more (a duplicate reply is harmless; a missing one is not).
      let page = 1;
      let last = 1;
      for (let n = 0; n < COMMENT_PAGE_BOUND; n++) {
        const res = await read(`/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
        if (res.status !== 200 || !Array.isArray(res.body)) throw failure(res, false);
        if (n === 0) { last = lastPageOf(res.link, 1); if (last > 1) { page = last; continue; } }
        const list = res.body as { user?: { login?: unknown } | null; body?: unknown }[];
        if (list.some((c) => typeof c.user?.login === "string" && engineLogins.includes(c.user.login) && typeof c.body === "string" && c.body.includes(marker))) return { posted: false };
        if (page <= 1) break;
        page--;
      }
      await this.comment(pr, text.includes(marker) ? text : `${marker}\n${text}`);
      return { posted: true };
    },
    async close(pr) {
      requireOwned(pr);
      const number = pr.number;
      const res = await write("PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
      if (res.status !== 200) throw failure(res, true);
    },
    async read(number) {
      if (!Number.isSafeInteger(number) || number <= 0) throw new PrError("BAD_ARGUMENT", "bad pull request number");
      const res = await read(`/repos/${repo}/pulls/${number}`);
      if (res.status !== 200) throw failure(res, false);
      return parsePull(res.body);
    },
    async reviewPage(pr, page) {
      requireOwned(pr);
      if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE_NUMBER) throw new PrError("BAD_ARGUMENT", "bad page");
      const res = await read(`/repos/${repo}/pulls/${pr.number}/reviews?per_page=${REVIEWS_PER_PAGE}&page=${page}`);
      if (res.status !== 200) throw failure(res, false);
      return { reviews: parseReviews(res.body), last: lastPageOf(res.link, page) };
    },
    async review(pr, reviewId) {
      requireOwned(pr);
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0) throw new PrError("BAD_ARGUMENT", "bad review id");
      const res = await read(`/repos/${repo}/pulls/${pr.number}/reviews/${reviewId}`);
      if (res.status === 404) return undefined;
      if (res.status !== 200) throw failure(res, false);
      const [one] = parseReviews([res.body]);
      return one;
    },
    async reviewComments(pr, reviewId) {
      requireOwned(pr);
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0) throw new PrError("BAD_ARGUMENT", "bad review id");
      // One page: the agent gets at most MAX_COMMENTS of them anyway, so a long list is cut here and never an error that stops the duty.
      const res = await read(`/repos/${repo}/pulls/${pr.number}/reviews/${reviewId}/comments?per_page=${REVIEWS_PER_PAGE}&page=1`);
      if (res.status !== 200) throw failure(res, false);
      return parseReviewComments(res.body);
    },
    async canWrite(login) {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]){0,38}$/.test(login)) return false;
      const res = await read(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
      if (res.status === 404) return false;
      if (res.status !== 200) throw failure(res, false);
      const b = res.body as { permission?: unknown; role_name?: unknown } | null;
      if (typeof b?.permission !== "string") throw new PrError("BAD_ANSWER", "GitHub answer: no permission");
      // `permission` is the legacy field (maintain reads as write, triage as read); `role_name` is the exact role.
      return ["admin", "write"].includes(b.permission) || (typeof b.role_name === "string" && ["admin", "maintain", "write"].includes(b.role_name));
    },
    async branchHead(branch) {
      assertTaskBranch(branch);
      const res = await read(`/repos/${repo}/git/ref/heads/${encodeRef(branch)}`);
      if (res.status === 404) return undefined;
      if (res.status !== 200) throw failure(res, false);
      const sha = ((res.body as { object?: { sha?: unknown } } | null)?.object ?? {}).sha;
      if (!isSha(sha)) throw new PrError("BAD_ANSWER", "GitHub answer: bad branch head");
      return sha;
    },
  };
}
