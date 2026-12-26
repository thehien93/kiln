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
    closed_by: { type: ["object", "null"], required: ["login"], properties: { login: { type: "string", maxLength: 100 }, type: { type: "string", maxLength: 32 } } },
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

const actor = {
  type: ["object", "null"],
  required: ["login", "type"],
  properties: { login: { type: "string", minLength: 1, maxLength: 100 }, type: { type: "string", maxLength: 32 } },
} as const;

const closedEvents = {
  type: "array",
  maxItems: 100,
  items: {
    type: "object",
    required: ["event"],
    properties: {
      event: { type: "string", maxLength: 64 },
      node_id: { type: "string", maxLength: 200 },
      created_at: { type: "string", maxLength: GITHUB_LIMITS.time },
      commit_id: { type: ["string", "null"], maxLength: 64 },
      actor,
      performed_via_github_app: {},
      label: { type: "object", required: ["name"], properties: { name: { type: "string", maxLength: GITHUB_LIMITS.labelName } } },
    },
  },
} as const;

const comments = {
  type: "array",
  maxItems: 100,
  items: {
    type: "object",
    required: ["body", "user"],
    properties: { id: { type: "integer", minimum: 1 }, body: { type: ["string", "null"], maxLength: GITHUB_LIMITS.body }, user: { type: ["object", "null"], required: ["login"], properties: { login: { type: "string", maxLength: 100 } } } },
  },
} as const;

const permission = { type: "object", required: ["permission"], properties: { permission: { type: "string", maxLength: 32 } } } as const;

const graphActor = {
  type: ["object", "null"],
  required: ["login", "__typename"],
  properties: { login: { type: "string", maxLength: 100 }, __typename: { type: "string", maxLength: 32 } },
} as const;

/** The answer of the one GraphQL query of `provenance`: creation, author, last body edit and its editor. */
const graphIssue = {
  type: "object",
  required: ["data"],
  properties: {
    errors: {},
    data: {
      type: ["object", "null"],
      properties: {
        repository: {
          type: ["object", "null"],
          properties: {
            issue: {
              type: ["object", "null"],
              required: ["createdAt", "lastEditedAt", "author", "editor"],
              properties: {
                createdAt: { type: "string", maxLength: GITHUB_LIMITS.time },
                lastEditedAt: { type: ["string", "null"], maxLength: GITHUB_LIMITS.time },
                author: graphActor,
                editor: graphActor,
              },
            },
          },
        },
      },
    },
  },
} as const;

/** The answer of the query for the events that decide trust (labeled, unlabeled, renamed), newest page first. */
const timelineNode = {
  type: "object",
  required: ["__typename", "id", "createdAt", "actor"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 200 },
    __typename: { enum: ["LabeledEvent", "UnlabeledEvent", "RenamedTitleEvent"] },
    createdAt: { type: "string", maxLength: GITHUB_LIMITS.time },
    actor: graphActor,
    label: { type: "object", required: ["name"], properties: { name: { type: "string", maxLength: GITHUB_LIMITS.labelName } } },
  },
} as const;
const graphTimeline = {
  type: "object",
  required: ["data"],
  properties: {
    errors: {},
    data: {
      type: ["object", "null"],
      properties: {
        repository: {
          type: ["object", "null"],
          properties: {
            issue: {
              type: ["object", "null"],
              required: ["timelineItems"],
              properties: {
                timelineItems: {
                  type: "object",
                  required: ["pageInfo", "nodes"],
                  properties: {
                    pageInfo: { type: "object", required: ["hasPreviousPage", "startCursor"], properties: { hasPreviousPage: { type: "boolean" }, startCursor: { type: ["string", "null"], maxLength: 200 } } },
                    nodes: { type: "array", maxItems: 100, items: timelineNode },
                  },
                },
              },
            },
          },
        },
      },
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
  closed_by?: { login: string; type?: string } | null;
  updated_at: string;
  pull_request?: unknown;
  labels: { name: string }[];
};
export type GithubActor = { login: string; type: string } | null;
export type GithubEvent = {
  event: string;
  node_id?: string;
  created_at?: string;
  commit_id?: string | null;
  actor?: GithubActor;
  performed_via_github_app?: unknown;
  label?: { name: string };
};
export type GraphActor = { login: string; __typename: string } | null;
export type GraphIssue = {
  errors?: unknown;
  data: { repository?: { issue?: { createdAt: string; lastEditedAt: string | null; author: GraphActor; editor: GraphActor } | null } | null } | null;
};
export type TimelineNode = { __typename: "LabeledEvent" | "UnlabeledEvent" | "RenamedTitleEvent"; id: string; createdAt: string; actor: GraphActor; label?: { name: string } };
export type GraphTimeline = {
  errors?: unknown;
  data: { repository?: { issue?: { timelineItems: { pageInfo: { hasPreviousPage: boolean; startCursor: string | null }; nodes: TimelineNode[] } } | null } | null } | null;
};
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
export const checkComments = checker<{ id?: number; body: string | null; user: { login: string } | null }[]>(comments, "comments");
export const checkPermission = checker<{ permission: string }>(permission, "a permission");
export const checkGraphTimeline = checker<GraphTimeline>(graphTimeline, "the issue's deciding events");
export const checkGraphIssue = checker<GraphIssue>(graphIssue, "the issue's edit history");
