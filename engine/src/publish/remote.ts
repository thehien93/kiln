import { GitError, assertAbsoluteDir, assertSha, runGit } from "../git/index.ts";
import { PublishError } from "./errors.ts";

export interface RemoteOptions {
  /** engine.git: only the place git runs in. */
  gitDir: string;
  url: string;
  env?: Readonly<Record<string, string>> | undefined;
  timeoutMs?: number | undefined;
  /** PEM bundle git should trust for https (a private CA); passed as http.sslCAInfo. */
  caFile?: string | undefined;
  redact: (text: string) => string;
}

const NO_REDIRECTS = ["-c", "http.followRedirects=false"];

/** Config common to every network call: no redirects, plus an optional CA file. */
function netConfig(opts: RemoteOptions): string[] {
  if (opts.caFile === undefined) return NO_REDIRECTS;
  assertAbsoluteDir(opts.caFile, "CA file");
  return [...NO_REDIRECTS, "-c", `http.sslCAInfo=${opts.caFile}`];
}

const RATE_LIMIT_RE = /rate limit|returned error: 429|too many requests/i;
const AUTH_RE = /returned error: (?:401|403|404)|authentication failed|could not read (?:username|password)|invalid (?:username or )?password|bad credentials|permission to .{1,200} denied|repository (?:'[^']{0,200}' )?not found|access denied/i;

/**
 * Turn a git failure into a PublishError whose text went through the redactor.
 * Authentication and rate-limit answers get their own codes: the first is not
 * retried with the same token, the second is retryable. git does not show
 * response headers, so a rate limit seen through git carries no delay.
 */
export function wrapGit(e: unknown, redact: (s: string) => string, what: string): never {
  if (!(e instanceof GitError)) throw e;
  const message = redact(`${what}: ${e.message}`).slice(0, 2000);
  const evidence = `${e.message}\n${e.stderr}`;
  if (RATE_LIMIT_RE.test(evidence)) {
    throw new PublishError("RATE_LIMITED", message, { details: { retryAfterMs: null }, retryable: true });
  }
  if (AUTH_RE.test(evidence)) {
    throw new PublishError("AUTH_FAILED", message, { details: { gitCode: e.code }, retryable: false });
  }
  throw new PublishError("PUSH_FAILED", message, {
    details: { gitCode: e.code, exitCode: e.exitCode },
    retryable: e.code === "TIMEOUT" || e.code === "GIT_FAILED",
  });
}

/** Head of one ref on the remote; null when the ref does not exist. Exact name match only. */
export async function readRemoteHead(opts: RemoteOptions, ref: string): Promise<string | null> {
  let out: string;
  try {
    const r = await runGit([...netConfig(opts), "ls-remote", "--refs", "--", opts.url, ref], {
      gitDir: opts.gitDir,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      maxOutputBytes: 1024 * 1024,
    });
    out = r.stdout.toString("utf8");
  } catch (e) {
    return wrapGit(e, opts.redact, "reading the remote head");
  }
  // ls-remote matches by suffix, so `refs/x/refs/heads/kiln/T` also answers: keep the exact name.
  const hits = out.split("\n").filter((l) => l.endsWith(`\t${ref}`));
  if (hits.length === 0) return null;
  if (hits.length > 1) throw new PublishError("PUSH_FAILED", "remote listed the same ref twice");
  try {
    return assertSha(hits[0]!.slice(0, hits[0]!.indexOf("\t")), "remote head");
  } catch {
    throw new PublishError("PUSH_FAILED", "remote answered with something that is not an object id");
  }
}

export type PushAttempt =
  | { kind: "ok" }
  | { kind: "stale" }
  | { kind: "rejected"; reason: string };

/**
 * One `git push` of `<sha>:<ref>` with an explicit lease. The refspec always
 * has a 40-hex source, so it can neither delete a ref nor push a tag. `lease`
 * is the last sha we pushed, or null for a ref that must not exist yet.
 */
export async function pushWithLease(
  opts: RemoteOptions, ref: string, sha: string, lease: string | null,
): Promise<PushAttempt> {
  assertSha(sha, "push sha");
  if (lease !== null) assertSha(lease, "lease sha");
  const args = [
    ...netConfig(opts), "-c", "push.followTags=false",
    "push", "--porcelain", "--no-follow-tags", "--no-verify", "--recurse-submodules=no",
    `--force-with-lease=${ref}:${lease ?? ""}`,
    "--", opts.url, `${sha}:${ref}`,
  ];
  let stdout: string;
  let exitCode: number;
  try {
    const r = await runGit(args, {
      gitDir: opts.gitDir,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      okExitCodes: [1],
      maxOutputBytes: 1024 * 1024,
    });
    stdout = r.stdout.toString("utf8");
    exitCode = r.exitCode;
  } catch (e) {
    return wrapGit(e, opts.redact, "git push");
  }
  if (exitCode === 0) return { kind: "ok" };
  const rejected = stdout.split("\n").find((l) => l.startsWith("!\t"));
  if (rejected === undefined) {
    throw new PublishError("PUSH_FAILED", "git push failed without naming a rejected ref");
  }
  if (rejected.includes("(stale info)")) return { kind: "stale" };
  const reason = rejected.split("\t").slice(2).join(" ");
  return { kind: "rejected", reason: opts.redact(reason).replace(/[^\x20-\x7e]/g, "?").slice(0, 200) };
}
