import { PrError } from "./errors.ts";

export const MAX_LIST = 100;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const MAX_TEXT = 500;

export type PullRequest = {
  number: number;
  nodeId: string;
  url: string;
  state: "open" | "closed";
  draft: boolean;
  merged: boolean;
  /** The merge commit, set only when merged. */
  mergeSha: string | null;
  /** Only the single-PR read has it; a list answer leaves it null. */
  mergedBy: string | null;
  /** Who opened it (`user.login`); null for a deleted account. */
  author: string | null;
  headRef: string;
  headSha: string;
  /** `owner/name` of the repository the head branch lives in; null when GitHub no longer has it (deleted fork). */
  headRepo: string | null;
  baseRef: string;
  baseRepo: string;
};

export const isSha = (v: unknown): v is string => typeof v === "string" && SHA_RE.test(v);

export function assertRepo(v: unknown): string {
  if (typeof v !== "string" || !REPO_RE.test(v) || v.includes("..")) throw new PrError("BAD_ARGUMENT", "repo must be owner/name");
  return v;
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new PrError("BAD_ANSWER", `GitHub answer: ${what} is not an object`);
  return v as Record<string, unknown>;
}

function str(v: unknown, what: string, max = MAX_TEXT): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new PrError("BAD_ANSWER", `GitHub answer: ${what} is not a short string`);
  return v;
}

function repoName(v: unknown, what: string): string | null {
  if (v === null) return null;
  const name = str(obj(v, what)["full_name"], `${what}.full_name`, 201);
  if (!REPO_RE.test(name)) throw new PrError("BAD_ANSWER", `GitHub answer: ${what}.full_name is not owner/name`);
  return name;
}

/** Checks one pull request object from GitHub (list or single) and copies out the fields we use. */
export function parsePull(raw: unknown): PullRequest {
  const o = obj(raw, "pull request");
  const number = o["number"];
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) throw new PrError("BAD_ANSWER", "GitHub answer: bad pull request number");
  const state = o["state"];
  if (state !== "open" && state !== "closed") throw new PrError("BAD_ANSWER", "GitHub answer: bad pull request state");
  if (typeof o["draft"] !== "boolean") throw new PrError("BAD_ANSWER", "GitHub answer: draft is not a boolean");
  const mergedAt = o["merged_at"];
  if (mergedAt !== null && typeof mergedAt !== "string") throw new PrError("BAD_ANSWER", "GitHub answer: bad merged_at");
  const mergeSha = o["merge_commit_sha"] ?? null;
  if (mergeSha !== null && !isSha(mergeSha)) throw new PrError("BAD_ANSWER", "GitHub answer: bad merge_commit_sha");
  const head = obj(o["head"], "head");
  const base = obj(o["base"], "base");
  const headSha = head["sha"];
  if (!isSha(headSha)) throw new PrError("BAD_ANSWER", "GitHub answer: bad head sha");
  const baseRepo = repoName(base["repo"], "base.repo");
  if (baseRepo === null) throw new PrError("BAD_ANSWER", "GitHub answer: base.repo is null");
  const by = o["merged_by"];
  const mergedBy = by === undefined || by === null ? null : str(obj(by, "merged_by")["login"], "merged_by.login", 100);
  const user = o["user"];
  const author = user === undefined || user === null ? null : str(obj(user, "user")["login"], "user.login", 100);
  const merged = mergedAt !== null;
  return {
    author,
    number,
    nodeId: str(o["node_id"], "node_id", 200),
    url: str(o["html_url"], "html_url", 300),
    state,
    draft: o["draft"],
    merged,
    mergeSha: merged ? mergeSha : null,
    mergedBy,
    headRef: str(head["ref"], "head.ref", 300),
    headSha,
    headRepo: repoName(head["repo"], "head.repo"),
    baseRef: str(base["ref"], "base.ref", 300),
    baseRepo,
  };
}

export function parsePullList(raw: unknown): PullRequest[] {
  if (!Array.isArray(raw)) throw new PrError("BAD_ANSWER", "GitHub answer: the pull request list is not an array");
  if (raw.length >= MAX_LIST) throw new PrError("BAD_ANSWER", "GitHub answer: too many pull requests for one branch");
  return raw.map(parsePull);
}
