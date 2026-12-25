import { execFile } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createContainer, createSlot, destroySlot, execInContainer, startContainer } from "../workspace/index.ts";
import type { ContainerHandle, Slot } from "../workspace/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { ensureEvalImage } from "./image.ts";

const run = promisify(execFile);
export const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;

export type EvalFixture = {
  env: TestEnv;
  slot: Slot;
  evalImage: string;
  fxDir: string;
  /** A container of the eval image on the slot network, labelled for cleanup, removed by name. */
  start(name: string, o?: { alias?: string; command?: string[]; fx?: boolean; home?: boolean }): Promise<ContainerHandle>;
  cleanup(): Promise<void>;
};

export async function setupEvalFixture(): Promise<EvalFixture> {
  const env = await setupTestEnv();
  const evalImage = await ensureEvalImage({ tag: `kiln-eval-test:${env.id}`, labels: env.labels });
  const fxDir = await mkdtemp(join(tmpdir(), `kiln-fx-${env.id}-`));
  await cp(FIXTURES, fxDir, { recursive: true });
  await run("chmod", ["-R", "a+rX", fxDir]);
  const project = `t${env.id}`;
  const slot = await createSlot({ projectId: project, slotId: env.newSlotId(), mirrorPath: env.mirror, env: {}, image: env.image, labels: env.labels, allowlist: [] });
  const made: string[] = [];
  return {
    env, slot, evalImage, fxDir,
    async start(name, o = {}) {
      const c = await createContainer({
        name: `kiln.${slot.key}.${name}`, image: evalImage, labels: { ...slot.labels, "kiln.role": name }, network: slot.network,
        ...(o.alias === undefined ? {} : { networkAlias: o.alias }), user: "10001:10001", workdir: "/work", command: o.command ?? ["sleep", "infinity"],
        mounts: o.fx === true ? [{ type: "bind", source: fxDir, target: "/fx", readonly: true }] : [],
        tmpfs: [{ target: "/home/kiln", sizeMb: 256, uid: 10001 }, { target: "/tmp", sizeMb: 512, uid: 10001 }],
      });
      made.push(c.name);
      await startContainer(c);
      return c;
    },
    async cleanup() {
      for (const n of made) await docker(["rm", "-f", n], { timeoutMs: 120_000 }).catch(() => {});
      await destroySlot(project, slot.slotId).catch(() => {});
      await docker(["image", "rm", evalImage], { timeoutMs: 120_000 }).catch(() => {});
      await rm(fxDir, { recursive: true, force: true });
      await env.cleanup();
    },
  };
}

/** Write a file into a running container through stdin, creating the directory (never through the argument list). */
export async function putFile(c: ContainerHandle, path: string, content: string): Promise<void> {
  const r = await execInContainer(c, { args: ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", path], stdin: content, timeoutMs: 30_000 });
  if (r.exitCode !== 0) throw new Error(`could not write ${path}: ${r.stderr.toString()}`);
}
