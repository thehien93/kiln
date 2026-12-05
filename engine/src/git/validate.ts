import { isAbsolute } from "node:path";
import { GitError } from "./errors.ts";

const SHA_RE = /^[0-9a-f]{40}$/;
// Printable ASCII subset that is always legal in a git ref and never special
// to a shell, a refspec or a revision expression.
const REF_CHARS_RE = /^[A-Za-z0-9._/-]+$/;
const MAX_REF_LENGTH = 200;

function bad(what: string, reason: string): GitError {
  return new GitError("INVALID_ARGUMENT", `invalid ${what}: ${reason}`);
}

/** A full lowercase 40-hex object id. Abbreviations and revision expressions are refused. */
export function assertSha(value: unknown, what = "sha"): string {
  if (typeof value !== "string" || !SHA_RE.test(value)) {
    throw bad(what, "expected a full 40 character lowercase hex object id");
  }
  return value;
}

/**
 * A full ref name such as `refs/heads/kiln/T-1`. Stricter than
 * `git check-ref-format` (ASCII whitelist) so that nothing here can be read
 * as an option, a refspec, a pathspec or a revision range.
 */
export function assertRefName(value: unknown, what = "ref"): string {
  if (typeof value !== "string" || value.length === 0) throw bad(what, "empty");
  if (value.length > MAX_REF_LENGTH) throw bad(what, "too long");
  if (value.startsWith("-")) throw bad(what, "starts with a dash");
  if (!REF_CHARS_RE.test(value)) throw bad(what, "contains a character outside [A-Za-z0-9._/-]");
  if (value.includes("..")) throw bad(what, "contains '..'");
  if (value.endsWith(".")) throw bad(what, "ends with '.'");
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) {
    throw bad(what, "empty path component");
  }
  for (const part of value.split("/")) {
    if (part.startsWith(".")) throw bad(what, "component starts with '.'");
    if (part.endsWith(".lock")) throw bad(what, "component ends with '.lock'");
  }
  return value;
}

/** A short branch name (no `refs/heads/` prefix). */
export function assertBranchName(value: unknown, what = "branch"): string {
  assertRefName(value, what);
  const name = value as string;
  if (name === "HEAD" || name.startsWith("refs/")) throw bad(what, "ambiguous name");
  return name;
}

/** A base branch. `kiln/` and `kiln-grade/` are engine-owned namespaces and may not hold a base. */
export function assertBaseBranch(value: unknown): string {
  const name = assertBranchName(value, "base branch");
  if (/^(kiln|kiln-grade)(\/|$)/.test(name)) throw bad("base branch", "inside an engine-owned namespace");
  return name;
}

/**
 * A remote git can fetch from: absolute local path, `file://`, `https://` or
 * `ssh://`. Credentials in the URL are refused because they would show up in
 * `ps` and in error text; pass them through per-call env instead.
 */
export function assertRemoteUrl(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw bad("remote url", "empty");
  if (/[\0\r\n]/.test(value)) throw bad("remote url", "contains a control character");
  if (value.startsWith("-")) throw bad("remote url", "starts with a dash");
  if (value.startsWith("/")) return value;
  const m = /^(file|https|ssh):\/\/([^/]*)/.exec(value);
  if (!m) throw bad("remote url", "scheme not allowed");
  const authority = m[2] ?? "";
  const at = authority.lastIndexOf("@");
  const userinfo = at === -1 ? "" : authority.slice(0, at);
  const host = authority.slice(at + 1);
  if (userinfo !== "" && (userinfo.includes(":") || m[1] !== "ssh")) {
    throw bad("remote url", "embedded credentials");
  }
  if (userinfo.startsWith("-") || host.startsWith("-")) throw bad("remote url", "user or host starts with a dash");
  if (m[1] !== "file" && (host === "" || /[%\s]/.test(authority))) throw bad("remote url", "bad host");
  return value;
}

/** A path inside a tree, as given to `<sha>:<path>`. */
export function assertTreePath(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw bad("path", "empty");
  if (value.includes("\0")) throw bad("path", "contains NUL");
  if (value.startsWith("/") || value.endsWith("/")) throw bad("path", "must be relative to the tree root");
  for (const part of value.split("/")) {
    if (part === "" || part === "." || part === "..") throw bad("path", "dot or empty component");
  }
  return value;
}

export function assertAbsoluteDir(value: unknown, what = "directory"): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    throw bad(what, "expected an absolute path");
  }
  return value;
}
