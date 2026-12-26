import { assertApiBase } from "../publish/token.ts";

/** What the doctor needs from GitHub, and the only thing in this module that touches the network. Tests pass a fake. */
export interface GithubClient {
  /** GET `path` (starting with `/`). Resolves with the status and the parsed JSON body (`undefined` for an empty body). Throws GithubError on anything that is not an answer. */
  get(path: string): Promise<GithubResponse>;
}

/** `date`: the `Date` header of the answer, exactly as GitHub sent it (not checked here; the reader that needs a time validates it). */
export type GithubResponse = { status: number; body: unknown; date?: string; /** The `Link` header (paging), cut to 2000 characters. */ link?: string };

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
export const MIN_RATE_WAIT_MS = 1_000;
const DEFAULT_RATE_WAIT_MS = 60_000;
/** A secondary limit is waited out this many times in a row (a minute, then longer each time); after that the 403 is a plain refusal for the owner to read. */
export const MAX_SECONDARY_WAITS = 5;
/** What GitHub's docs say a secondary limit answers (403, no `retry-after`, no `x-ratelimit-remaining: 0`). */
const SECONDARY_RE = /secondary rate limit|abuse detection/i;

/**
 * The one place that knows GitHub's rate limits (docs: 403 or 429 with `retry-after`, or with `x-ratelimit-remaining` 0 and
 * `x-ratelimit-reset`; a secondary limit has neither and says so in its message: wait at least a minute, then longer each time).
 * All clients of an engine share one gate: while it is held no request is sent (no busy loop, no second ban), each call fails
 * at once with RATE_LIMITED and the engine's other parts go on. The hold is measured on a MONOTONIC clock, so a jump of the
 * wall clock neither opens the gate early nor keeps it closed; `retryAt` (wall time) is only what a person is told.
 */
export interface RateGate {
  /** The hold in force, or undefined when GitHub may be asked now. */
  held(): { until: number; retryAt: number } | undefined;
  /** Holds for `waitMs` (clamped to the lower and upper bound); returns the hold. A longer hold already in force stays. */
  hold(waitMs: number): { until: number; retryAt: number };
  /** Secondary limits in a row without an answer that was not limited; the count of the next wait. */
  strike(): number;
  /** An answer that was not rate-limited: the series of secondary limits is over. */
  clear(): void;
}

export function createRateGate(o: { now?: () => number; mono?: () => number } = {}): RateGate {
  const now = o.now ?? Date.now;
  const mono = o.mono ?? (() => performance.now());
  let cur: { until: number; retryAt: number } | undefined;
  let strikes = 0;
  return {
    held() {
      if (cur !== undefined && cur.until <= mono()) cur = undefined;
      return cur;
    },
    hold(waitMs) {
      const ms = Math.min(MAX_RATE_WAIT_MS, Math.max(MIN_RATE_WAIT_MS, Number.isFinite(waitMs) ? waitMs : DEFAULT_RATE_WAIT_MS));
      const until = mono() + ms;
      if (cur === undefined || until > cur.until || cur.until <= mono()) cur = { until, retryAt: now() + ms };
      return cur;
    },
    strike: () => ++strikes,
    clear() { strikes = 0; },
  };
}

/**
 * How long GitHub asks to wait, from the headers of a 403 or 429; undefined when the answer is not a rate limit. A DURATION: the
 * reset header is GitHub's epoch, so it is read against the `Date` header of the same answer, never against this machine's clock; without a
 * usable `Date` the wait is a fixed minute, never none.
 */
export function rateLimitWaitMs(status: number, h: Headers): number | undefined {
  if (status !== 403 && status !== 429) return undefined;
  const raw = h.get("retry-after");
  const after = Number(raw);
  if (raw !== null && raw.trim() !== "" && Number.isFinite(after) && after >= 0) return after * 1000;
  if (h.get("x-ratelimit-remaining") === "0") {
    const reset = Number(h.get("x-ratelimit-reset"));
    const server = Date.parse(h.get("date") ?? "");
    return Number.isFinite(reset) && reset > 0 && Number.isFinite(server) ? reset * 1000 - server : DEFAULT_RATE_WAIT_MS;
  }
  return status === 429 ? DEFAULT_RATE_WAIT_MS : undefined;
}

/** A secondary limit by its documented message, cleaned and bounded; a 403 that is a missing permission does not match. */
export function isSecondaryLimit(status: number, text: string): boolean {
  if (status !== 403) return false;
  try {
    const m = (JSON.parse(text) as { message?: unknown } | null)?.message;
    return typeof m === "string" && SECONDARY_RE.test(m.slice(0, 500));
  } catch {
    return false;
  }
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

type FetchPlan = { method: string; token: string; userAgent: string; timeoutMs: number; unknown: boolean; payload?: string };

/** One request; every failure is a GithubError that says whether a write may have been applied. A fetch error can carry the request, headers included: none of it is kept. */
async function fetchOnce(doFetch: typeof fetch, url: string, p: FetchPlan): Promise<Response> {
  try {
    return await doFetch(url, {
      method: p.method, redirect: "error", signal: AbortSignal.timeout(p.timeoutMs),
      headers: {
        Authorization: `Bearer ${p.token}`, Accept: "application/vnd.github+json", "User-Agent": p.userAgent, "X-GitHub-Api-Version": "2022-11-28",
        ...(p.payload === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(p.payload === undefined ? {} : { body: p.payload }),
    });
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError") throw new GithubError("TIMEOUT", `no answer from GitHub within ${p.timeoutMs} ms`, p.unknown);
    throw new GithubError("NETWORK", "could not reach GitHub", p.unknown);
  }
}

/**
 * Documented: wait at least a minute, longer each time. After MAX_SECONDARY_WAITS the gate stays closed at the longest wait (never a request per
 * tick) and the message tells the owner what else a 403 like this may be; a good answer is what ends the series.
 */
function secondaryWait(n: number): [number, string] {
  const why = n <= MAX_SECONDARY_WAITS ? "GitHub secondary rate limit" : `GitHub keeps answering 403 as a secondary rate limit after ${MAX_SECONDARY_WAITS} waits (check the App's permissions and the installation: a refusal that is not a limit reads the same)`;
  return [DEFAULT_RATE_WAIT_MS * 2 ** Math.min(n - 1, 10), why];
}

function parseAnswer(res: Response, text: string, unknown: boolean): GithubResponse {
  const date = res.headers.get("date") ?? undefined;
  const link = res.headers.get("link");
  const extra = { ...(date === undefined ? {} : { date }), ...(link === null ? {} : { link: link.slice(0, 2000) }) };
  if (text.trim() === "") return { status: res.status, body: undefined, ...extra };
  try {
    return { status: res.status, body: JSON.parse(text) as unknown, ...extra };
  } catch {
    throw new GithubError("NOT_JSON", "the answer from GitHub is not JSON", unknown);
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
  const limited = (waitMs: number, why: string): GithubError => new GithubError("RATE_LIMITED", why, false, gate.hold(waitMs).retryAt);

  async function request(method: "GET" | GithubMethod, path: string, payload?: string): Promise<GithubResponse> {
    if (!PATH_RE.test(path) || path.includes("..") || path.includes("//")) throw new GithubError("BAD_REQUEST", "the request path is not valid");
    // Once a write is on its way, every failure below leaves its result unknown.
    const unknown = method !== "GET";
    const blocked = gate.held();
    if (blocked !== undefined) throw new GithubError("RATE_LIMITED", "GitHub asked to wait: no request was sent", false, blocked.retryAt);
    const res = await fetchOnce(doFetch, `${base}${path}`, { method, token: opts.token, userAgent, timeoutMs, unknown, ...(payload === undefined ? {} : { payload }) });
    const waitMs = rateLimitWaitMs(res.status, res.headers);
    if (waitMs !== undefined) {
      await res.body?.cancel().catch(() => undefined);
      throw limited(waitMs, "GitHub rate limit: the request was refused and nothing was applied");
    }
    let text: string;
    try {
      text = await readBody(res, max);
    } catch (e) {
      if (e instanceof GithubError) throw new GithubError(e.code, e.message, unknown);
      throw new GithubError("NETWORK", "the answer from GitHub was cut off", unknown);
    }
    if (isSecondaryLimit(res.status, text)) {
      const [waitMs, why] = secondaryWait(gate.strike());
      throw limited(waitMs, `${why}: the request was refused and nothing was applied`);
    }
    gate.clear();
    return parseAnswer(res, text, unknown);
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
