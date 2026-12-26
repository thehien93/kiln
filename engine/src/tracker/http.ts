import { GithubError } from "../doctor/github.ts";
import type { GithubResponse } from "../doctor/github.ts";
import { TrackerError } from "./types.ts";

/**
 * What the adapter needs from GitHub: reads, and writes. The reads are `GithubClient` of the doctor. The write
 * transport is NOT here: it belongs to the GitHub write client of `engine/src/pr/` (#33), which must give the
 * installation token `Issues: write` (spec 7.2). Until it exists, only tests pass an implementation.
 */
export interface GithubIssuesApi {
  get(path: string): Promise<GithubResponse>;
  send(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<GithubResponse>;
}

export const REF = /^[1-9][0-9]{0,9}$/;

export function config(ok: boolean, what: string): void {
  if (!ok) throw new TrackerError("INVALID_CONFIG", `the GitHub Issues setting ${what} is not valid`);
}

export async function callWithDate(run: () => Promise<GithubResponse>, expected: readonly number[]): Promise<{ body: unknown; date: string | undefined; link: string | undefined }> {
  let res: GithubResponse;
  try {
    res = await run();
  } catch (e) {
    if (e instanceof GithubError) throw new TrackerError("UPSTREAM", `GitHub gave no usable answer (${e.code})`);
    throw new TrackerError("UPSTREAM", "GitHub gave no usable answer");
  }
  if (res.status === 404 || res.status === 410) throw new TrackerError("NOT_FOUND", "the ticket or the repository does not exist for this token", res.status);
  if (!expected.includes(res.status)) throw new TrackerError("UNEXPECTED_STATUS", `GitHub answered with status ${res.status}`, res.status);
  return { body: res.body, date: res.date, link: res.link };
}

export async function call(run: () => Promise<GithubResponse>, expected: readonly number[]): Promise<unknown> {
  return (await callWithDate(run, expected)).body;
}

const IMF = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** The time GitHub says it is, from a `Date` header: the one fixed format, a real date, or a TrackerError. Never the engine's own clock. */
export function githubTime(header: string | undefined): string {
  const t = header !== undefined && IMF.test(header) ? Date.parse(header) : Number.NaN;
  if (!Number.isFinite(t)) throw new TrackerError("BAD_ANSWER", "GitHub gave no usable Date header");
  return new Date(t).toISOString();
}

export function guardRef(ref: string): void {
  if (!REF.test(ref)) throw new TrackerError("INVALID_REQUEST", "the ticket reference is not an issue number");
}

