import { Ajv } from "ajv";
import type { ValidateFunction } from "ajv";
import { TrackerError } from "./types.ts";

/**
 * Limits from GitHub's documentation (title 256 characters, body 65536 characters, label name 50, 100 labels).
 * Characters, not bytes: a 4-byte character counts once in GitHub's limit, so ajv's own length is the right unit.
 */
export const GITHUB_LIMITS = Object.freeze({ title: 256, body: 65_536, labelName: 50, labels: 100, url: 2048, time: 40 });

const ajv = new Ajv({ strict: true, allErrors: false });

const issue = {
  type: "object",
  required: ["number", "html_url", "title", "body", "state", "labels", "updated_at"],
  properties: {
    number: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
    html_url: { type: "string", maxLength: GITHUB_LIMITS.url, pattern: "^https://[^\\s]+$" },
    title: { type: "string", maxLength: GITHUB_LIMITS.title },
    body: { type: ["string", "null"], maxLength: GITHUB_LIMITS.body },
    state: { enum: ["open", "closed"] },
    state_reason: { type: ["string", "null"], maxLength: 32 },
    closed_at: { type: ["string", "null"], maxLength: GITHUB_LIMITS.time },
    updated_at: { type: "string", maxLength: GITHUB_LIMITS.time },
    pull_request: {},
    labels: {
      type: "array",
      maxItems: GITHUB_LIMITS.labels,
      items: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string", minLength: 1, maxLength: GITHUB_LIMITS.labelName } },
      },
    },
  },
} as const;

const issueList = { type: "array", maxItems: 100, items: issue } as const;

const closedEvents = {
  type: "array",
  maxItems: 100,
  items: {
    type: "object",
    required: ["event"],
    properties: {
      event: { type: "string", maxLength: 64 },
      created_at: { type: "string", maxLength: GITHUB_LIMITS.time },
      commit_id: { type: ["string", "null"], maxLength: 64 },
    },
  },
} as const;

const created = {
  type: "object",
  required: ["id", "created_at"],
  properties: { id: { type: "integer", minimum: 1 }, created_at: { type: "string", maxLength: GITHUB_LIMITS.time } },
} as const;

export type GithubIssue = {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  closed_at?: string | null;
  updated_at: string;
  pull_request?: unknown;
  labels: { name: string }[];
};
export type GithubEvent = { event: string; created_at?: string; commit_id?: string | null };
export type GithubCreated = { id: number; created_at: string };

function checker<T>(schema: object, what: string): (data: unknown) => T {
  const validate: ValidateFunction = ajv.compile(schema);
  return (data) => {
    if (!validate(data)) throw new TrackerError("BAD_ANSWER", `GitHub's answer for ${what} does not match its documented shape`);
    return data as T;
  };
}

export const checkIssue = checker<GithubIssue>(issue, "an issue");
export const checkIssueList = checker<GithubIssue[]>(issueList, "a list of issues");
export const checkEvents = checker<GithubEvent[]>(closedEvents, "issue events");
export const checkCreated = checker<GithubCreated>(created, "a created comment");
