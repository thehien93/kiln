import { makePartMasker } from "../git/env.ts";
import { PublishError } from "./errors.ts";

/**
 * The longest token Kiln takes. GitHub gives no maximum: App installation tokens have about 520 characters since October 2026
 * (`ghs_<app id>_<JWT>`) and their length varies. The bound only keeps a broken answer out of a header.
 */
export const MAX_TOKEN_CHARS = 4096;
const MIN_TOKEN_CHARS = 8;

/** Printable ASCII without spaces, within the bounds. GitHub may change the format again, so nothing else is assumed. */
export function isTokenShape(value: unknown): value is string {
  return typeof value === "string" && value.length >= MIN_TOKEN_CHARS && value.length <= MAX_TOKEN_CHARS && /^[\x21-\x7e]+$/.test(value);
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const USER = "x-access-token";

/** The origin (`https://host[:port]`) a token may be sent to; https only, except for localhost. */
export function tokenOrigin(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new PublishError("INVALID_ARGUMENT", "remote url is not a valid URL");
  }
  const local = LOCAL_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new PublishError("INVALID_ARGUMENT", "a token may only be sent over https (http only for localhost)");
  }
  if (u.username !== "" || u.password !== "") throw new PublishError("INVALID_ARGUMENT", "remote url has embedded credentials");
  return u.origin;
}

/**
 * Per-call env that gives git a token for one origin and nowhere else:
 * `http.<origin>/.extraHeader` applies only to URLs under that prefix, so a
 * redirect or a submodule URL on another host never sees it (redirects are also
 * switched off by the push routine). The token is in env only, never in an
 * argument. `KILN_PUSH_TOKEN` is there so that runGit's redactor, which masks
 * every env value and its base64 forms, also masks the bare token.
 */
export function gitAuthEnv(remoteUrl: string, token: string): Record<string, string> {
  if (!isTokenShape(token)) {
    throw new PublishError("INVALID_ARGUMENT", "token has an unexpected shape");
  }
  const origin = tokenOrigin(remoteUrl);
  const basic = Buffer.from(`${USER}:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    KILN_PUSH_TOKEN: token,
  };
}

function base64Windows(secret: string): string[] {
  const out: string[] = [];
  const n = Buffer.byteLength(secret);
  for (let off = 0; off < 3; off++) {
    const full = Buffer.concat([Buffer.alloc(off), Buffer.from(secret)]).toString("base64");
    // Only characters that depend on the secret's bytes alone, whatever surrounds them.
    const chunk = full.slice(Math.ceil((8 * off) / 6), Math.floor((8 * (off + n)) / 6));
    if (chunk.length >= 8) out.push(chunk, chunk.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return out;
}

/**
 * Masks the token wherever it can show up: bare, percent-encoded, in the Basic
 * header, and as base64 of the bare token or of `x-access-token:<token>` at any
 * alignment. Needed because a whole header in env is masked as one string, which
 * leaves the bare token unmasked.
 */
export function makeTokenRedactor(token: string): (text: string) => string {
  const basic = Buffer.from(`${USER}:${token}`).toString("base64");
  const header = `Authorization: Basic ${basic}`;
  const forms = new Set<string>([token, encodeURIComponent(token), basic, header]);
  for (const s of [token, `${USER}:${token}`]) for (const w of base64Windows(s)) forms.add(w);
  const ordered = [...forms].filter((f) => f.length > 0).sort((a, b) => b.length - a.length);
  const maskPart = makePartMasker(ordered.filter((f) => f !== header));
  return (text) => {
    let out = text.replace(/\b(Basic|Bearer) [A-Za-z0-9+/=_-]+/gi, "$1 ***");
    for (const f of ordered) out = out.split(f).join("***");
    return maskPart(out);
  };
}
