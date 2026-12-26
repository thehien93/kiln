import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { docker } from "../../src/workspace/docker-cli.ts";
import { ensureRunnerImage } from "../../src/workspace/image.ts";
import { destroySlot, listSlots } from "../../src/workspace/slot.ts";
import { watchDaemon } from "./docker-canary.ts";
import { watchDockerCalls } from "./docker-evidence.ts";

// On when any docker test imports this module, not only when it calls setupTestEnv: calls over 5 s are named on stderr (#98).
watchDockerCalls();
watchDaemon();

const run = promisify(execFile);
const GIT_ENV = { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" };
const IDENT = ["-c", "user.name=kiln-test", "-c", "user.email=kiln-test@example.invalid"];

export interface TestEnv {
  /** Value of the kiln.test label on everything this test file creates. */
  id: string;
  labels: Record<string, string>;
  image: string;
  dir: string;
  mirror: string;
  mirrorHead: string;
  slotIds: string[];
  newSlotId: () => string;
  cleanup: () => Promise<void>;
}

async function git(args: string[], cwd?: string): Promise<string> {
  return (await run("git", [...IDENT, ...args], { cwd, env: GIT_ENV })).stdout.trim();
}

/** Image (own tag, removed at the end), a bare mirror.git with one commit, and bookkeeping for cleanup. */
export async function setupTestEnv(): Promise<TestEnv> {
  const id = randomBytes(5).toString("hex");
  const labels = { "kiln.test": id };
  const tag = `kiln-runner-test:${id}`;
  const image = await ensureRunnerImage({ tag, labels });
  const dir = await realpath(await mkdtemp(join(tmpdir(), `kiln-ws-${id}-`)));
  await chmod(dir, 0o755);
  const src = join(dir, "src");
  await git(["init", "-q", "-b", "main", src]);
  await writeFile(join(src, "a.txt"), "one\n");
  await git(["add", "."], src);
  await git(["commit", "-q", "-m", "one"], src);
  const mirror = join(dir, "mirror.git");
  await git(["clone", "-q", "--bare", src, mirror]);
  await run("chmod", ["-R", "a+rX", dir]);
  const mirrorHead = await git(["--git-dir", mirror, "rev-parse", "HEAD"]);
  const slotIds: string[] = [];
  return {
    id, labels, image, dir, mirror, mirrorHead, slotIds,
    newSlotId: () => { const s = `s${randomBytes(4).toString("hex")}`; slotIds.push(s); return s; },
    cleanup: async () => {
      // Only resources carrying this test's label, by exact id.
      for (const s of await listSlots({ labels })) await destroySlot(s.projectId, s.slotId).catch(() => {});
      for (const sid of slotIds) await destroySlot("t" + id, sid).catch(() => {});
      await docker(["image", "rm", tag], { timeoutMs: 120_000 }).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Everything labelled kiln.test=<id>: containers, networks, volumes. */
export async function leftovers(id: string): Promise<string[]> {
  const f = ["--filter", `label=kiln.test=${id}`];
  const out: string[] = [];
  for (const [kind, args] of [["container", ["ps", "-aq"]], ["network", ["network", "ls", "-q"]], ["volume", ["volume", "ls", "-q"]]] as const) {
    for (const l of (await docker([...args, ...f], { timeoutMs: 120_000 })).split("\n").filter(Boolean)) out.push(`${kind} ${l}`);
  }
  return out;
}
