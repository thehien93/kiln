import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Io } from "../entry.ts";
import { loadGuardrailPaths } from "../guardrails/kit.ts";
import { APP_LOGIN_ENV } from "./app-login.ts";
import { runDoctor } from "./doctor.ts";
import { createGithubClient } from "./github.ts";
import { installKit } from "./install.ts";
import type { InstallHooks } from "./install.ts";
import { NOT_PROVED } from "./not-proved.ts";
import { localRepoSource, localWorkflowSource } from "./sources.ts";
import type { Report } from "./types.ts";

export type DoctorContext = {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  fetch?: typeof fetch;
  /** Test seam for the race window of install. */
  installHooks?: InstallHooks;
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const MAX_PROJECT_BYTES = 256 * 1024;

export const DOCTOR_USAGE = `  install [dir]   Copy the kit templates into a project (never overwrites), then run the doctor
      --id <id> --remote <github.com/owner/name> --base <branch>   fill in .kiln/project.yaml
      --token-env <NAME>     name of the environment variable that holds the GitHub App installation token
  doctor [dir]    Check the contract, the token, the required checks and the secrets in CI (exit 1 on any error)
      --token-env <NAME>     as above (never read from a file)
`;

async function readProject(dir: string): Promise<string> {
  const file = `${dir}/.kiln/project.yaml`;
  const st = await lstat(file);
  if (!st.isFile()) throw new Error(".kiln/project.yaml is not a regular file");
  if (st.size > MAX_PROJECT_BYTES) throw new Error(".kiln/project.yaml is too large");
  return await readFile(file, "utf8");
}

function tokenOf(name: string | undefined, ctx: DoctorContext): string | undefined {
  if (name === undefined) return undefined;
  if (!ENV_NAME_RE.test(name)) throw new Error("--token-env must be the name of an environment variable");
  const v = ctx.env[name];
  return v === undefined || v === "" ? undefined : v;
}

function print(report: Report, io: Io): void {
  for (const f of report.findings) (f.level === "error" ? io.stderr : io.stdout)(`${f.level} ${f.code}: ${f.message}\n`);
  io.stdout(report.ok ? "kiln doctor: ok\n" : "kiln doctor: errors found\n");
  for (const n of NOT_PROVED) io.stdout(`not proved: ${n.text}\n`);
}

async function check(dir: string, tokenEnv: string | undefined, requireToken: boolean, io: Io, ctx: DoctorContext, install = false, guardrailWritten = false): Promise<number> {
  const token = tokenOf(tokenEnv, ctx);
  const client = token === undefined ? undefined : createGithubClient({ token, ...(ctx.fetch === undefined ? {} : { fetch: ctx.fetch }) });
  const report = await runDoctor({
    projectYaml: await readProject(dir),
    guardrailGlobs: await loadGuardrailPaths(),
    token, client, requireToken, env: ctx.env,
    // The login only matters once the App is in the environment (kiln start); a doctor run before that stays as it was.
    ...(ctx.env["KILN_GITHUB_APP_ID"] === undefined ? {} : { app: { login: ctx.env[APP_LOGIN_ENV], appId: ctx.env["KILN_GITHUB_APP_ID"] } }),
    localWorkflows: await localWorkflowSource(dir),
    // install reads the files it just wrote (nothing is committed yet); doctor reads the base commit.
    localRepo: (base) => localRepoSource(dir, base, install),
    ...(install ? { guardrailLinesWritten: guardrailWritten } : {}),
  });
  print(report, io);
  return report.ok ? 0 : 1;
}

export async function doctorCommand(args: string[], io: Io, ctx: DoctorContext): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { "token-env": { type: "string" } } });
  if (positionals.length > 1) throw Object.assign(new Error("expected at most one directory"), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
  return await check(resolve(ctx.cwd, positionals[0] ?? "."), values["token-env"], true, io, ctx);
}

export async function installCommand(args: string[], io: Io, ctx: DoctorContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { "token-env": { type: "string" }, id: { type: "string" }, remote: { type: "string" }, base: { type: "string" } },
  });
  if (positionals.length > 1) throw Object.assign(new Error("expected at most one directory"), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
  const dir = resolve(ctx.cwd, positionals[0] ?? ".");
  const r = await installKit({
    target: dir,
    ...(ctx.installHooks === undefined ? {} : { hooks: ctx.installHooks }),
    ...(values.id === undefined ? {} : { id: values.id }),
    ...(values.remote === undefined ? {} : { remote: values.remote }),
    ...(values.base === undefined ? {} : { base: values.base }),
  });
  io.stdout(`kiln install: ${r.created.length} created, ${r.kept.length} kept (not overwritten)\n`);
  for (const k of r.kept) io.stdout(`kept ${k.replace(/[\u0000-\u001f\u007f]/g, "?")}\n`);
  for (const c of r.changed) io.stderr(`error install_target_changed: a directory of ${c.replace(/[\u0000-\u001f\u007f]/g, "?")} changed while install ran; the file may be outside the project\n`);
  const code = await check(dir, values["token-env"], false, io, ctx, true, r.created.includes(".kiln/guardrail-paths"));
  return r.changed.length > 0 ? 1 : code;
}
