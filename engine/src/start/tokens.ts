import { readFileSync } from "node:fs";
import type { RateGate } from "../doctor/github.ts";
import { createTokenProvider } from "../publish/index.ts";
import type { PermissionLevel, TokenProvider } from "../publish/index.ts";

/**
 * One token for each purpose, each with the smallest permissions that its calls need (spec 7.2). There is no token that holds
 * everything, and the tracker never gets the default of the publisher (`DEFAULT_PERMISSIONS`: contents, pull requests, checks,
 * statuses). The tracker's calls are: read and label tickets, comment, close (issues, write) and ask whether a login may write
 * (`GET .../collaborators/{login}/permission`, which needs only Metadata, read, and GitHub adds that to every token).
 */
export const TRACKER_PERMISSIONS: Readonly<Record<string, PermissionLevel>> = Object.freeze({ issues: "write" });
/** Publishing, and the reconciler's reads of pull requests and checks: the four of `DEFAULT_PERMISSIONS`, written out so a change of the default does not widen this token. */
export const PUBLISH_PERMISSIONS: Readonly<Record<string, PermissionLevel>> = Object.freeze({ contents: "write", pull_requests: "write", checks: "read", statuses: "read" });

export type AppEnv = { appId: string; keyFile: string; installationId: string };

export function appEnvOf(env: Readonly<Record<string, string | undefined>>): AppEnv | undefined {
  const [appId, keyFile, installationId] = [env["KILN_GITHUB_APP_ID"], env["KILN_GITHUB_APP_KEY_FILE"], env["KILN_GITHUB_INSTALLATION_ID"]];
  return appId === undefined || keyFile === undefined || installationId === undefined ? undefined : { appId, keyFile, installationId };
}

export type TokenProviders = { tracker: TokenProvider; publish: TokenProvider };

/** `repository` is `owner/name`. `apiBaseUrl` and `fetch` are test seams (the publisher refuses plain http except for localhost). */
export function tokenProviders(o: { app: AppEnv; repository: string; clock: () => Date; apiBaseUrl?: string; fetch?: typeof fetch; gate?: RateGate }): TokenProviders {
  const privateKey = readFileSync(o.app.keyFile, "utf8");
  const common = { appId: o.app.appId, installationId: o.app.installationId, privateKey, repository: o.repository, clock: o.clock, ...(o.gate === undefined ? {} : { gate: o.gate }), ...(o.apiBaseUrl === undefined ? {} : { apiBaseUrl: o.apiBaseUrl }), ...(o.fetch === undefined ? {} : { fetch: o.fetch }) };
  return {
    tracker: createTokenProvider({ ...common, permissions: TRACKER_PERMISSIONS }),
    publish: createTokenProvider({ ...common, permissions: PUBLISH_PERMISSIONS }),
  };
}
