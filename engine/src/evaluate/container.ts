import { spawn } from "node:child_process";
import { fileListPrefix } from "./filelist-sweep.ts";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContainer, execInContainer, isContainerRunning, killContainerProcesses, proxyEnv, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Slot } from "../workspace/index.ts";
import { dockerEnv, docker, runDocker } from "../workspace/docker-cli.ts";
import { cloneWorkspace } from "../transfer/index.ts";
import type { ExecExit, ExecFn } from "../adapters/agent/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { TransferError } from "../transfer/index.ts";
import { EVAL_APP_ALIAS, EVAL_CHECKOUT, EVAL_FILES, EVAL_HOME } from "./config.ts";
import { DOCKER_CALL_MS } from "../verify/docker-run.ts";
import { EvaluateFailure } from "./errors.ts";

const UID = 10001;
/** The only env the evaluator container has. No token, no key, no proxy: the model key reaches the CLI through apiKeyHelper. */
export const EVAL_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/local/bin:/usr/bin:/bin", HOME: EVAL_HOME, LANG: "C.UTF-8", PLAYWRIGHT_BROWSERS_PATH: "/opt/pw-browsers", DISABLE_AUTOUPDATER: "1",
};

/**
 * The env of the evaluator CLI: EVAL_ENV plus the slot proxy variables. The slot network is `--internal`, so the proxy is the
 * only way to the model API (and only to hosts of the slot allowlist). The app is reached directly (NO_PROXY). The MCP guard
 * removes every proxy variable before it starts the browser server, and the browser config names its own dead proxy.
 */
export const evalCliEnv = (direct: readonly string[] = []): Record<string, string> => ({ ...EVAL_ENV, ...proxyEnv([EVAL_APP_ALIAS, ...direct]) });

export type EvalBox = { container: ContainerHandle; volume: string; slot: Slot; /** Host dir of the file list mount, removed by removeBoxFiles. */ listDir?: string };

const names = (slot: Slot): { container: string; volume: string } => ({ container: `kiln.${slot.key}.eval`, volume: `kiln.${slot.key}.eval-work` });

/**
 * Remove the eval container (it holds the API key in its tmpfs) and then its volume, by their names: this finds a box of an
 * earlier run too. Never throws. A call that does not answer within `timeoutMs` counts as not removed. Returns true only when both are gone (a missing one counts as gone).
 */
export async function removeEvalBox(slot: Slot, timeoutMs: number = DOCKER_CALL_MS): Promise<boolean> {
  const n = names(slot);
  const gone = (r: { exitCode: number | null; stderr: Buffer } | undefined, what: RegExp): boolean => r !== undefined && (r.exitCode === 0 || what.test(r.stderr.toString()));
  const c = await runDocker(["rm", "-f", "--volumes", n.container], { bin: slot.runner.bin, timeoutMs }).catch(() => undefined);
  const v = await runDocker(["volume", "rm", "--force", n.volume], { bin: slot.runner.bin, timeoutMs }).catch(() => undefined);
  return gone(c, /No such container/i) && gone(v, /No such volume/i);
}

/**
 * The evaluator's own container (spec 7.4 container eval): its OWN volume, the mirror read-only, a tmpfs HOME and
 * /tmp, the slot network. No mount of the runner's volume, `$KILN_HOME`, engine.git, the host HOME or the docker
 * socket. Everything carries the slot labels, so `destroySlot` removes it on every path.
 */
export async function startEvalBox(slot: Slot, o: { image: string; mirrorPath: string; extraAlias?: string; fileList?: string }): Promise<EvalBox> {
  const n = names(slot);
  let listDir: string | undefined;
  try {
    // A box of an earlier run in this slot (same names) is removed first: every run starts from a new volume and a new container.
    if (!(await removeEvalBox(slot))) throw new Error("a box of an earlier run could not be removed");
    // The file list (names of the head) lives outside the checkout, on a read-only mount: the evaluator can read it and not change it.
    if (o.fileList !== undefined) {
      listDir = await mkdtemp(join(tmpdir(), fileListPrefix()));
      createdListDirs.add(listDir);
      await writeFile(join(listDir, "files.txt"), o.fileList!, { mode: 0o644 });
      await chmod(listDir, 0o755);
    }
    await docker(["volume", "create", ...Object.entries({ ...slot.labels, "kiln.role": "eval-work" }).flatMap(([k, v]) => ["--label", `${k}=${v}`]), n.volume], { bin: slot.runner.bin, timeoutMs: DOCKER_CALL_MS });
    const container = await createContainer({
      bin: slot.runner.bin, name: n.container, image: o.image, labels: { ...slot.labels, "kiln.role": "eval" }, network: slot.network,
      ...(o.extraAlias === undefined ? {} : { networkAlias: o.extraAlias }),
      user: `${UID}:${UID}`, workdir: EVAL_CHECKOUT, env: EVAL_ENV, command: ["sleep", "infinity"],
      mounts: [
        { type: "volume", source: n.volume, target: EVAL_CHECKOUT }, { type: "bind", source: o.mirrorPath, target: "/mirror.git", readonly: true },
        ...(listDir === undefined ? [] : [{ type: "bind" as const, source: listDir, target: "/kiln-files", readonly: true }]),
      ],
      tmpfs: [{ target: EVAL_HOME, sizeMb: 256, uid: UID }, { target: "/tmp", sizeMb: 512, uid: UID }],
    });
    await startContainer(container);
    return { container, volume: n.volume, slot, ...(listDir === undefined ? {} : { listDir }) };
  } catch (e) {
    // The box is lost with the error, so nothing will ever call removeBoxFiles for it.
    if (listDir !== undefined) {
      await rm(listDir, { recursive: true, force: true }).catch(() => undefined);
      createdListDirs.delete(listDir);
    }
    throw new EvaluateFailure("docker_failed", `the eval container could not be started: ${String((e as Error).message).slice(0, 200)}`);
  }
}

/** The evaluator's own checkout of exactly `sha`, cloned from the read-only mirror inside the container. */
/** Tests only: limits of the checkout scripts (`kiln-limits.mjs` reads them from the environment). */
export type WalkLimits = { maxBytes?: number; maxEntries?: number };

export function walkLimitEnv(l: WalkLimits | undefined): Record<string, string> {
  return { ...(l?.maxEntries === undefined ? {} : { KILN_WALK_MAX_ENTRIES: String(l.maxEntries) }), ...(l?.maxBytes === undefined ? {} : { KILN_WALK_MAX_BYTES: String(l.maxBytes) }) };
}

export async function cloneEvalCheckout(project: ProjectGit, box: EvalBox, sha: string, base: string, limits?: WalkLimits): Promise<void> {
  try {
    await cloneWorkspace(project, box.container, { sha, base, onNonEmpty: "refuse" });
    await defangLinks(box, limits === undefined ? {} : { limits });
  } catch (e) {
    if (e instanceof TransferError) throw new EvaluateFailure("checkout_failed", `the evaluator checkout failed: ${e.code}`);
    throw e;
  }
}

/**
 * Second layer for B4 (review of #108), independent of the CLI's permission rules: no symlink of the PR survives in the
 * evaluator's checkout. Each one becomes a regular file with the link's target text, as `core.symlinks=false` would write it
 * (same blob id). The CLI, the MCP server or a tool bug then has no link to follow out of the checkout (to the key file, HOME,
 * /proc, /mirror.git, /etc). The post-run check expects exactly this (`linksAsFiles`). Reasons for this choice over refusing
 * a PR with links: honest PRs have links (`node_modules/.bin`, docs), and a refusal would block them; the evaluator reads
 * text, and the diff already shows each link as its target text.
 */
export async function defangLinks(box: EvalBox, o: { limits?: WalkLimits; dir?: string } = {}): Promise<number> {
  const set = Object.entries(walkLimitEnv(o.limits)).map(([k, v]) => `${k}=${v}`);
  const limit = set.length === 0 ? [] : ["env", ...set];
  const r = await execInContainer(box.container, { args: [...limit, "node", "/opt/kiln/kiln-defang-links.mjs", o.dir ?? EVAL_CHECKOUT], timeoutMs: 120_000 });
  // Exit 3 (over a limit of kiln-limits.mjs: entries or bytes) is about the content of the head: the same head fails the same way,
  // so a retry is pointless: BLOCKED with the reason. Anything else is a failure of the machine.
  if (r.exitCode === 3) throw new EvaluateFailure("checkout_refused", `the head cannot be checked out for the evaluator: ${r.stderr.toString().slice(0, 160)}`);
  if (r.exitCode !== 0) throw new EvaluateFailure("checkout_failed", `links in the checkout could not be replaced: ${r.stderr.toString().slice(0, 120)}`);
  return Number(r.stdout.toString().trim());
}

/** Write a file into the HOME tmpfs through stdin (never through an argument), mode 0600. */
export async function putHomeFile(c: ContainerHandle, path: string, content: string): Promise<void> {
  const r = await execInContainer(c, { args: ["sh", "-c", 'umask 077 && mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", path], stdin: content, timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new EvaluateFailure("docker_failed", `could not write ${path} into the eval container`);
}

/** Kit files and the key. The key goes only into `EVAL_FILES.key`, read by apiKeyHelper, never into an env. */
export async function installKit(c: ContainerHandle, files: { settings: string; mcp: string; playwright: string; key: string }): Promise<void> {
  await putHomeFile(c, EVAL_FILES.settings, files.settings);
  await putHomeFile(c, EVAL_FILES.mcp, files.mcp);
  await putHomeFile(c, EVAL_FILES.playwright, files.playwright);
  await putHomeFile(c, EVAL_FILES.key, files.key);
}

/** An ExecFn that runs argv in the container as `docker exec -i ... env -i K=V ... argv`: exactly this env, the prompt on stdin. */
export function containerExec(c: ContainerHandle): ExecFn {
  return async (req) => {
    const envArgs = Object.entries(req.env).map(([k, v]) => `${k}=${v}`);
    const args = ["exec", "-i", ...(req.cwd === undefined ? [] : ["--workdir", req.cwd]), c.name, "env", "-i", ...envArgs, ...req.argv];
    const child = spawn("docker", args, { env: dockerEnv(), stdio: ["pipe", "pipe", "pipe"] });
    const exit = new Promise<ExecExit>((resolve) => {
      child.on("error", (e) => resolve({ code: null, signal: null, startError: `${e.name}: ${(e as NodeJS.ErrnoException).code ?? e.message}` }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    for (const s of [child.stdin, child.stdout, child.stderr]) s.on("error", () => {});
    child.stdin.end(req.stdin);
    return { stdout: child.stdout, stderr: child.stderr, exit, kill: () => void killContainerProcesses(c, { restart: false }).catch(() => {}) };
  };
}

/** Stop everything in the eval container and keep it stopped, so nothing can write while the checkout is read. */
export async function freezeEval(box: EvalBox): Promise<void> {
  try {
    await killContainerProcesses(box.container, { restart: false });
    // The proof that nothing can write any more: the container is stopped now, whoever killed it.
    if (await isContainerRunning(box.container)) throw new Error("the eval container still runs after the kill");
  } catch (e) {
    throw new EvaluateFailure("checkout_unverifiable", `the eval container could not be stopped: ${String((e as Error).message).slice(0, 200)}`);
  }
}

const createdListDirs = new Set<string>();

/** Remove every file-list dir this process made and not yet removed (the end of a test file, or a shutdown). */
export async function removeAllBoxFiles(): Promise<void> {
  for (const d of [...createdListDirs]) {
    await rm(d, { recursive: true, force: true });
    createdListDirs.delete(d);
  }
}

/** Remove the host files of the box (the file list). The containers and the volume go with `destroySlot`. */
export async function removeBoxFiles(box: EvalBox): Promise<void> {
  if (box.listDir === undefined) return;
  await rm(box.listDir, { recursive: true, force: true });
  createdListDirs.delete(box.listDir);
}
