import { GithubError } from "../doctor/github.ts";
import type { GithubResponse } from "../doctor/github.ts";
import type { GithubIssuesOptions } from "./github-issues.ts";
import type { GithubIssuesApi } from "./http.ts";

export type Call = { method: string; path: string; body?: unknown };
type Handler = (call: Call) => GithubResponse | Error;

/** A fake GitHub that logs every call, so a test asserts the exact log (nothing ran is never "at most one call"). */
export function fakeApi(handler: Handler): { api: GithubIssuesApi; log: Call[] } {
  const log: Call[] = [];
  const run = async (call: Call): Promise<GithubResponse> => {
    log.push(call);
    const out = handler(call);
    if (out instanceof Error) throw out;
    return out;
  };
  return {
    log,
    api: {
      get: (path) => run({ method: "GET", path }),
      send: (method, path, body) => run(body === undefined ? { method, path } : { method, path, body }),
    },
  };
}

export const OK = (body: unknown, status = 200, link?: string): GithubResponse => ({ status, body, ...(link === undefined ? {} : { link }) });
/** The `Link` header GitHub sends for a list of `last` pages. */
export const linkTo = (path: string, last: number): string => `<https://api.github.com${path}?page=2>; rel="next", <https://api.github.com${path}?page=${last}>; rel="last"`;

export function issueJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    html_url: "https://github.com/acme/site/issues/42",
    title: "RSVP form loses emoji",
    body: "The form drops emoji.",
    state: "open",
    state_reason: null,
    closed_at: null,
    updated_at: "2026-12-01T10:00:00Z",
    labels: [{ name: "kiln:ready" }],
    ...over,
  };
}

export function options(api: GithubIssuesApi, over: Partial<GithubIssuesOptions> = {}): GithubIssuesOptions {
  return {
    api,
    engineLogin: "kiln-app[bot]",
    owner: "acme",
    repo: "site",
    readyLabels: ["kiln:ready"],
    states: { claimed: "kiln:running", review: "kiln:review", blocked: "kiln:blocked", done: "closed" },
    ...over,
  };
}

export const upstreamDown = (): GithubError => new GithubError("NETWORK", "could not reach GitHub");
