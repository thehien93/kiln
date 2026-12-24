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

export async function call(run: () => Promise<GithubResponse>, expected: readonly number[]): Promise<unknown> {
  let res: GithubResponse;
  try {
    res = await run();
  } catch (e) {
    if (e instanceof GithubError) throw new TrackerError("UPSTREAM", `GitHub gave no usable answer (${e.code})`);
    throw new TrackerError("UPSTREAM", "GitHub gave no usable answer");
  }
  if (res.status === 404 || res.status === 410) throw new TrackerError("NOT_FOUND", "the ticket or the repository does not exist for this token");
  if (!expected.includes(res.status)) throw new TrackerError("UNEXPECTED_STATUS", `GitHub answered with status ${res.status}`);
  return res.body;
}

export function guardRef(ref: string): void {
  if (!REF.test(ref)) throw new TrackerError("INVALID_REQUEST", "the ticket reference is not an issue number");
}

