import { assertApiBase } from "../publish/token.ts";

/** What the doctor needs from GitHub, and the only thing in this module that touches the network. Tests pass a fake. */
export interface GithubClient {
  /** GET `path` (starting with `/`). Resolves with the status and the parsed JSON body (`undefined` for an empty body). Throws GithubError on anything that is not an answer. */
  get(path: string): Promise<GithubResponse>;
}

export type GithubResponse = { status: number; body: unknown };

export type GithubErrorCode = "TIMEOUT" | "NETWORK" | "TOO_LARGE" | "NOT_JSON" | "BAD_REQUEST";

/** All of these are infrastructure: GitHub gave no usable answer, which is never read as "nothing there". Messages are fixed text. */
export class GithubError extends Error {
  readonly code: GithubErrorCode;
  constructor(code: GithubErrorCode, message: string) {
    super(message);
    this.name = "GithubError";
    this.code = code;
  }
}

export const MAX_GITHUB_BODY_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_API = "https://api.github.com";
const PATH_RE = /^\/[A-Za-z0-9._~\-/%:=?&,]*$/;

export interface GithubClientOptions {
  /** Required (L118): the doctor must never be built without the token it has to mask. */
  token: string;
  fetch?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
  maxBodyBytes?: number;
}

/** Reads at most `max` bytes, counted as bytes while streaming, and decodes them strictly. */
async function readBody(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new GithubError("TOO_LARGE", `the answer from GitHub is over ${max} bytes`);
    }
    chunks.push(value);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new GithubError("NOT_JSON", "the answer from GitHub is not valid UTF-8");
  }
}

export function createGithubClient(opts: GithubClientOptions): GithubClient {
  const base = assertApiBase(opts.apiBaseUrl ?? DEFAULT_API);
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const max = opts.maxBodyBytes ?? MAX_GITHUB_BODY_BYTES;
  return {
    async get(path: string): Promise<GithubResponse> {
      if (!PATH_RE.test(path) || path.includes("..") || path.includes("//")) throw new GithubError("BAD_REQUEST", "the request path is not valid");
      let res: Response;
      try {
        res = await doFetch(`${base}${path}`, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: `Bearer ${opts.token}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "kiln-doctor",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
      } catch (e) {
        const name = (e as { name?: string } | null)?.name;
        if (name === "TimeoutError" || name === "AbortError") throw new GithubError("TIMEOUT", `no answer from GitHub within ${timeoutMs} ms`);
        // A fetch error can carry the request, headers included: none of it is kept.
        throw new GithubError("NETWORK", "could not reach GitHub");
      }
      let text: string;
      try {
        text = await readBody(res, max);
      } catch (e) {
        if (e instanceof GithubError) throw e;
        throw new GithubError("NETWORK", "the answer from GitHub was cut off");
      }
      if (text.trim() === "") return { status: res.status, body: undefined };
      try {
        return { status: res.status, body: JSON.parse(text) as unknown };
      } catch {
        throw new GithubError("NOT_JSON", "the answer from GitHub is not JSON");
      }
    },
  };
}

/** URL-encodes each segment of a branch name. The caller has already validated the name. */
export function encodeRef(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}
