import { GithubError } from "./github.ts";
import type { GithubClient } from "./github.ts";
import type { Finding } from "./types.ts";

/** The environment variable that names the App's login for `kiln start`. */
export const APP_LOGIN_ENV = "KILN_GITHUB_APP_LOGIN";

/** `<slug>[bot]`: a slug is lowercase letters, digits and dashes (GitHub shortens App names to at most 34 characters; a little room is left). */
const LOGIN_RE = /^([a-z0-9](?:[a-z0-9-]{0,38}))\[bot\]$/;

/** Why `login` cannot be the login of a GitHub App, or `undefined` when its shape is right. */
export function appLoginProblem(login: string): string | undefined {
  if (LOGIN_RE.test(login)) return undefined;
  return `${APP_LOGIN_ENV} must look like <slug>[bot] (lowercase letters, digits and dashes, then [bot]), as in my-kiln-app[bot]`;
}

const err = (code: Finding["code"], message: string): Finding => ({ level: "error", code, message });

/** `GET /apps/{slug}` (public): the numeric id of the App. */
function readAppId(body: unknown): number | undefined {
  const id = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>)["id"] : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export type AppIdentity = { login: string | undefined; appId: string | undefined };

/**
 * `login` is what `kiln start` treats as its own: its comments, closes and pull requests. A wrong value makes the
 * engine read its own comments as a stranger's. The token only proves the installation, so the check goes through the
 * App: GitHub answers `GET /apps/<slug>` with the App's id, which must be `appId` (the one the token was minted for).
 * Without `appId` only the existence of the App is proved. The `client` is optional: the shape is checked offline.
 */
export async function checkAppLogin(client: GithubClient | undefined, who: AppIdentity): Promise<Finding[]> {
  if (who.login === undefined || who.login === "") return [err("app_login_missing", `${APP_LOGIN_ENV} is not set: kiln start needs the login of the App (<slug>[bot])`)];
  const bad = appLoginProblem(who.login);
  if (bad !== undefined) return [err("app_login_shape", bad)];
  if (client === undefined) return [];
  const slug = who.login.slice(0, -"[bot]".length);
  try {
    const res = await client.get(`/apps/${slug}`);
    if (res.status === 404) return [err("app_login_mismatch", `no GitHub App has the slug ${slug}: ${APP_LOGIN_ENV} is not the login of an App`)];
    const id = res.status === 200 ? readAppId(res.body) : undefined;
    if (id === undefined) return [err("app_login_unproven", `GET /apps/${slug} did not give the App's id (status ${res.status})`)];
    if (who.appId !== undefined && String(id) !== who.appId) {
      return [err("app_login_mismatch", `${APP_LOGIN_ENV} names the App with id ${id}, but the token is made for App id ${who.appId}`)];
    }
    return [];
  } catch (e) {
    return [err("github_unreachable", e instanceof GithubError ? e.message : "GitHub could not be asked")];
  }
}
