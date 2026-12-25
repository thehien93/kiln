import { assertApiBase } from "../publish/token.ts";

/** What the doctor needs from GitHub, and the only thing in this module that touches the network. Tests pass a fake. */
export interface GithubClient {
  /** GET `path` (starting with `/`). Resolves with the status and the parsed JSON body (`undefined` for an empty body). Throws GithubError on anything that is not an answer. */
  get(path: string): Promise<GithubResponse>;
}

/** `date`: the `Date` header of the answer, exactly as GitHub sent it (not checked here; the reader that needs a time validates it). */
export type GithubResponse = { status: number; body: unknown; date?: string };

export type GithubMethod = "POST" | "PATCH" | "PUT" | "DELETE";

/** The client with write calls (pull requests). `get` stays the only thing the doctor uses. */
export interface GithubWriteClient extends GithubClient {
  /**
   * Sends a write. Never retried here. A GithubError with `outcomeUnknown` set means the request may have been
   * applied (no answer, a cut-off answer): the caller reads the state back before it does anything else.
   */
  send(method: GithubMethod, path: string, body?: unknown): Promise<GithubResponse>;
}

export type GithubErrorCode = "TIMEOUT" | "NETWORK" | "TOO_LARGE" | "NOT_JSON" | "BAD_REQUEST" | "RATE_LIMITED";

/** All of these are infrastructure: GitHub gave no usable answer, which is never read as "nothing there". Messages are fixed text. */
export class GithubError extends Error {
  readonly code: GithubErrorCode;
  /** True only for a write that was sent and has no usable answer: it may or may not have been applied. */
  readonly outcomeUnknown: boolean;
  /** RATE_LIMITED only: the time (ms since the epoch) before which GitHub is not asked again. */
  readonly retryAt: number | undefined;
  constructor(code: GithubErrorCode, message: string, outcomeUnknown = false, retryAt?: number) {
    super(message);
    this.name = "GithubError";
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
    this.retryAt = retryAt;
  }
}

export const MAX_RATE_WAIT_MS = 15 * 60_000;
const DEFAULT_RATE_WAIT_MS = 60_000;

/**
 * The one place that knows GitHub's rate limits (docs: 403 or 429 with `retry-after`, or with `x-ratelimit-remaining` 0 and
 * `x-ratelimit-reset`; otherwise wait at least a minute). All clients of an engine share one gate: while it is held no request
 * is sent (no busy loop, no second ban), each call fails at once with RATE_LIMITED and the engine's other parts go on.
 * The wait is cut to `maxWaitMs`.
 */
export interface RateGate {
  /** The time GitHub may be asked again, or undefined when it may be asked now. */
  blockedUntil(): number | undefined;
  hold(retryAt: number): number;
}

export function createRateGate(o: { now?: () => number; maxWaitMs?: number } = {}): RateGate {
  const now = o.now ?? Date.now;
  const max = o.maxWaitMs ?? MAX_RATE_WAIT_MS;
  let until = 0;
  return {
    blockedUntil: () => (until > now() ? until : undefined),
    hold(retryAt) {
      until = Math.max(until, Math.min(retryAt, now() + max));
      return until;
    },
  };
}

/** When GitHub says to try again, from the headers of a 403 or 429; undefined when the answer is not a rate limit. */
export function rateLimitRetryAt(status: number, h: Headers, nowMs: number): number | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const after = Number(h.get("retry-after"));
  if (h.get("retry-after") !== null && Number.isFinite(after) && after >= 0) return nowMs + after * 1000;
  if (h.get("x-ratelimit-remaining") === "0") {
    const reset = Number(h.get("x-ratelimit-reset"));
    return Number.isFinite(reset) && reset > 0 ? reset * 1000 : nowMs + DEFAULT_RATE_WAIT_MS;
  }
  return status === 429 ? nowMs + DEFAULT_RATE_WAIT_MS : undefined;
}

export const MAX_GITHUB_BODY_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_API = "https://api.github.com";
export const MAX_GITHUB_REQUEST_BYTES = 256 * 1024;
const PATH_RE = /^\/[A-Za-z0-9._~\-/%:=?&,]*$/;

export interface GithubClientOptions {
  /** Required (L118): the doctor must never be built without the token it has to mask. */
  token: string;
  fetch?: typeof fetch;
  apiBaseUrl?: string;
  timeoutMs?: number;
  maxBodyBytes?: number;
  userAgent?: string;
  /** Shared by all clients of one engine (see RateGate). Without one a rate limit still ends the call with RATE_LIMITED. */
  gate?: RateGate;
  now?: () => number;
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

export function createGithubClient(opts: GithubClientOptions): GithubWriteClient {
  const base = assertApiBase(opts.apiBaseUrl ?? DEFAULT_API);
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const max = opts.maxBodyBytes ?? MAX_GITHUB_BODY_BYTES;
  const userAgent = opts.userAgent ?? "kiln-doctor";
  const nowMs = opts.now ?? Date.now;
  const gate = opts.gate ?? createRateGate({ now: nowMs });

  async function request(method: "GET" | GithubMethod, path: string, payload?: string): Promise<GithubResponse> {
    if (!PATH_RE.test(path) || path.includes("..") || path.includes("//")) throw new GithubError("BAD_REQUEST", "the request path is not valid");
    // Once a write is on its way, every failure below leaves its result unknown.
    const unknown = method !== "GET";
    const blocked = gate.blockedUntil();
    if (blocked !== undefined) throw new GithubError("RATE_LIMITED", "GitHub asked to wait: no request was sent", false, blocked);
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${opts.token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": userAgent,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(payload === undefined ? {} : { body: payload }),
      });
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") throw new GithubError("TIMEOUT", `no answer from GitHub within ${timeoutMs} ms`, unknown);
      // A fetch error can carry the request, headers included: none of it is kept.
      throw new GithubError("NETWORK", "could not reach GitHub", unknown);
    }
    const retryAt = rateLimitRetryAt(res.status, res.headers, nowMs());
    if (retryAt !== undefined) {
      await res.body?.cancel().catch(() => undefined);
      throw new GithubError("RATE_LIMITED", "GitHub rate limit: the request was refused and nothing was applied", false, gate.hold(retryAt));
    }
    let text: string;
    try {
      text = await readBody(res, max);
    } catch (e) {
      if (e instanceof GithubError) throw new GithubError(e.code, e.message, unknown);
      throw new GithubError("NETWORK", "the answer from GitHub was cut off", unknown);
    }
    const date = res.headers.get("date") ?? undefined;
    if (text.trim() === "") return { status: res.status, body: undefined, ...(date === undefined ? {} : { date }) };
    try {
      return { status: res.status, body: JSON.parse(text) as unknown, ...(date === undefined ? {} : { date }) };
    } catch {
      throw new GithubError("NOT_JSON", "the answer from GitHub is not JSON", unknown);
    }
  }

  return {
    get: (path) => request("GET", path),
    async send(method, path, body) {
      // No body (a DELETE, for one) is sent as no body: JSON.stringify(undefined) is undefined, not text.
      const payload = body === undefined ? undefined : JSON.stringify(body);
      if (payload !== undefined && Buffer.byteLength(payload) > MAX_GITHUB_REQUEST_BYTES) throw new GithubError("TOO_LARGE", `the request is over ${MAX_GITHUB_REQUEST_BYTES} bytes`);
      return request(method, path, payload);
    },
  };
}

/** URL-encodes each segment of a branch name. The caller has already validated the name. */
export function encodeRef(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}
