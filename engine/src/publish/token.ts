import type { RateGate } from "../doctor/github.ts";
import { isTokenShape } from "./auth-env.ts";
import { PublishError, type PublishErrorCode } from "./errors.ts";
import { loadAppKey, signAppJwt } from "./jwt.ts";

export type PermissionLevel = "read" | "write";

/** The permissions spec 7.2 gives the engine's token. `workflows` is deliberately absent and refused. */
export const DEFAULT_PERMISSIONS: Readonly<Record<string, PermissionLevel>> = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
};
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["contents", "pull_requests", "checks", "statuses", "issues"]);

const DEFAULT_API = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SKEW_MS = 5 * 60_000;
const MAX_BODY_BYTES = 256 * 1024;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface TokenProviderOptions {
  appId: string;
  /** PEM, read by the caller from wherever the owner keeps it. */
  privateKey: string;
  installationId: string;
  /** `owner/name`: the single repository the token is limited to. */
  repository: string;
  clock: () => Date;
  apiBaseUrl?: string;
  permissions?: Readonly<Record<string, PermissionLevel>>;
  timeoutMs?: number;
  /** Refresh this long before the token expires. Default 5 minutes. */
  refreshSkewMs?: number;
  fetch?: typeof fetch;
  /** The gate every GitHub client of one engine shares: a rate limit seen here holds them all, and one seen by them holds this. */
  gate?: RateGate;
}

export interface InstallationToken {
  token: string;
  expiresAt: Date;
}

export interface TokenProvider {
  getToken(): Promise<InstallationToken>;
  /** Forget the cached token, e.g. after git answered 401. */
  invalidate(): void;
}

/** https only; plain http for localhost so tests can use a fake server. Exact host match: `localhost.evil.com` fails. */
export function assertApiBase(value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new PublishError("TOKEN_CONFIG", "apiBaseUrl is not a valid URL");
  }
  const okScheme = u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname));
  if (!okScheme) throw new PublishError("TOKEN_CONFIG", "apiBaseUrl must be https (http only for localhost)");
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") {
    throw new PublishError("TOKEN_CONFIG", "apiBaseUrl must not carry credentials, a query or a fragment");
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

function checkPermissions(p: Readonly<Record<string, PermissionLevel>>): Record<string, PermissionLevel> {
  const out: Record<string, PermissionLevel> = {};
  for (const [k, v] of Object.entries(p)) {
    if (!ALLOWED_PERMISSIONS.has(k)) throw new PublishError("TOKEN_CONFIG", `permission not allowed: ${k.slice(0, 40)}`);
    if (v !== "read" && v !== "write") throw new PublishError("TOKEN_CONFIG", `permission level for ${k} must be read or write`);
    out[k] = v;
  }
  if (Object.keys(out).length === 0) throw new PublishError("TOKEN_CONFIG", "at least one permission is required");
  return out;
}

/**
 * How long GitHub asks us to wait: `Retry-After` (seconds or a date), or, when
 * `x-ratelimit-remaining` is 0, the time until `x-ratelimit-reset`. null when it
 * says nothing, which also means a 403 is a refusal and not a rate limit.
 */
const UNKNOWN_WAIT_MS = 60_000;

export function retryDelayMs(headers: Headers, now: Date): number | null {
  const server = Date.parse(headers.get("date") ?? "");
  const serverNow = Number.isFinite(server) ? server : now.getTime();
  const retry = headers.get("retry-after");
  if (retry !== null) {
    if (/^\d{1,9}$/.test(retry)) return Number(retry) * 1000;
    const at = Date.parse(retry);
    if (!Number.isNaN(at)) return Math.max(0, at - serverNow);
  }
  const reset = headers.get("x-ratelimit-reset");
  if (headers.get("x-ratelimit-remaining") === "0" && reset !== null && /^\d{1,12}$/.test(reset)) {
    // GitHub's epoch against GitHub's clock (the Date of the same answer), never against this machine's. Without a Date: a fixed minute, never none.
    return Number.isFinite(server) ? Math.max(0, Number(reset) * 1000 - server) : UNKNOWN_WAIT_MS;
  }
  return null;
}

function fail(code: PublishErrorCode, message: string, retryable = false): never {
  throw new PublishError(code, message, { retryable });
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return fail("TOKEN_MALFORMED", "the token answer is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Check the answer grants no more than was asked: one selected repository, no extra permission. */
function parseAnswer(text: string, now: Date, repository: string, asked: Readonly<Record<string, PermissionLevel>>): InstallationToken {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return fail("TOKEN_MALFORMED", "the token answer is not JSON");
  }
  const o = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  const token = o["token"];
  const expires = o["expires_at"];
  if (!isTokenShape(token)) return fail("TOKEN_MALFORMED", "the answer has no usable token");
  const expiresAt = typeof expires === "string" ? new Date(expires) : new Date(Number.NaN);
  if (Number.isNaN(expiresAt.getTime())) return fail("TOKEN_MALFORMED", "the answer has no valid expires_at");
  if (expiresAt.getTime() <= now.getTime()) return fail("TOKEN_MALFORMED", "the token is already expired");
  if (o["repository_selection"] !== "selected") return fail("TOKEN_MALFORMED", "the token is not limited to selected repositories");
  const repos = o["repositories"];
  const names = Array.isArray(repos) ? repos.map((r) => (r as { full_name?: unknown } | null)?.full_name) : [];
  if (names.length !== 1 || typeof names[0] !== "string" || names[0].toLowerCase() !== repository.toLowerCase()) {
    return fail("TOKEN_MALFORMED", "the token is not limited to the requested repository");
  }
  const granted = o["permissions"];
  if (typeof granted === "object" && granted !== null) {
    for (const [k, v] of Object.entries(granted)) {
      const want = asked[k];
      const ok = want === undefined ? k === "metadata" && v === "read" : v === want || (want === "write" && v === "read");
      if (!ok) return fail("TOKEN_MALFORMED", `the token grants a permission that was not requested: ${k.slice(0, 40)}`);
    }
  }
  return { token, expiresAt };
}

export function createTokenProvider(opts: TokenProviderOptions): TokenProvider {
  if (!/^\d{1,20}$/.test(String(opts.appId))) throw new PublishError("TOKEN_CONFIG", "appId must be numeric");
  if (!/^\d{1,20}$/.test(String(opts.installationId))) throw new PublishError("TOKEN_CONFIG", "installationId must be numeric");
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(opts.repository);
  if (!m) throw new PublishError("TOKEN_CONFIG", "repository must be owner/name");
  const repoName = m[2]!;
  const key = loadAppKey(opts.privateKey);
  const base = assertApiBase(opts.apiBaseUrl ?? DEFAULT_API);
  const permissions = checkPermissions(opts.permissions ?? DEFAULT_PERMISSIONS);
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const skewMs = opts.refreshSkewMs ?? DEFAULT_SKEW_MS;
  const url = `${base}/app/installations/${opts.installationId}/access_tokens`;

  let cached: InstallationToken | null = null;
  let inflight: Promise<InstallationToken> | null = null;

  async function request(): Promise<InstallationToken> {
    const held = opts.gate?.held();
    if (held !== undefined) {
      throw new PublishError("RATE_LIMITED", "GitHub asked to wait: no request was sent", { retryable: true, details: { retryAfterMs: Math.max(0, held.retryAt - opts.clock().getTime()) } });
    }
    const jwt = signAppJwt(String(opts.appId), key, opts.clock());
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "kiln-engine",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({ repositories: [repoName], permissions }),
      });
      const status = res.status;
      if (status === 200 || status === 201) return parseAnswer(await readCapped(res), opts.clock(), opts.repository, permissions);
      await res.body?.cancel();
      if (status === 401) return fail("TOKEN_UNAUTHORIZED", "GitHub refused the app JWT (401): check the app id, key and clock");
      const delay = retryDelayMs(res.headers, opts.clock());
      if (status === 429 || (status === 403 && delay !== null)) {
        opts.gate?.hold(delay ?? UNKNOWN_WAIT_MS);
        throw new PublishError("RATE_LIMITED", `GitHub rate limit (${status})`, { retryable: true, details: { retryAfterMs: delay } });
      }
      if (status === 403) return fail("TOKEN_FORBIDDEN", "GitHub refused the token request (403)");
      if (status === 404) return fail("TOKEN_NOT_FOUND", "installation not found (404)");
      if (status >= 500) return fail("TOKEN_SERVER", `GitHub answered ${status}`, true);
      return fail("TOKEN_MALFORMED", `unexpected status ${status}`);
    } catch (e) {
      if (e instanceof PublishError) throw e;
      const name = (e as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        return fail("TOKEN_TIMEOUT", `no answer from GitHub within ${timeoutMs} ms`, true);
      }
      // fetch errors can carry the request; none of it is kept.
      return fail("TOKEN_NETWORK", "could not reach GitHub", true);
    }
  }

  return {
    async getToken(): Promise<InstallationToken> {
      if (cached && opts.clock().getTime() < cached.expiresAt.getTime() - skewMs) return cached;
      inflight ??= request()
        .then((t) => {
          cached = t;
          return t;
        })
        .finally(() => {
          inflight = null;
        });
      return await inflight;
    },
    invalidate(): void {
      cached = null;
    },
  };
}
