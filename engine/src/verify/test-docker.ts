import { docker } from "../workspace/docker-cli.ts";
import { createSlot, destroySlot } from "../workspace/index.ts";
import type { Slot } from "../workspace/index.ts";
import { setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { ensureVerifyImage } from "./image.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture, FixtureFiles } from "./test-fixture.ts";
import { verifyHead } from "./run.ts";
import type { VerifyOptions, VerifyReport } from "./run.ts";

/** Shared setup of the docker tests of this module: images, one slot, and a labelled cleanup. */
export interface VerifyEnv {
  t: TestEnv;
  slot: Slot;
  image: string;
  fixture: Fixture;
  run: (o?: Partial<VerifyOptions>) => Promise<VerifyReport>;
  /** A fixture commit whose `verify` command is `sh scripts/<name>.sh [arg]`. */
  withScript: (name: string, body: string, files?: FixtureFiles) => Promise<string>;
  cleanup: () => Promise<void>;
}

/** A model key in the slot env (the runner has it). Built at run time so no scanner sees a literal key. */
export const CANARY = ["sk", "ant", "api03", "CANARY-verify-must-not-see-0123456789"].join("-");

export const WRITABLE = ["test-results/", "coverage", "node_modules/.cache"];

export interface EnvOptions {
  /** Egress `host:port` entries of the slot proxy (a test that installs from the registry). */
  allowlist?: string[];
  /** Create the slot DB service (postgres) for `database: true` runs. */
  database?: boolean;
}

export async function setupVerifyEnv(extra: FixtureFiles = {}, opts: EnvOptions = {}): Promise<VerifyEnv> {
  const t = await setupTestEnv();
  const project = `t${t.id}`;
  const image = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
  const slot = await createSlot({ projectId: project, slotId: t.newSlotId(), mirrorPath: t.mirror, env: { ANTHROPIC_API_KEY: CANARY }, allowlist: opts.allowlist ?? [], image: t.image, labels: t.labels, ...(opts.database ? { database: true } : {}) });
  const fixture = await buildFixture(extra);
  const run = (o: Partial<VerifyOptions> = {}): Promise<VerifyReport> => verifyHead({
    slot, project: fixture.project, sha: fixture.sha, image, labels: t.labels,
    commands: { setupInstall: "make -f Makefile setup-install", verify: "scripts/verify" }, writablePaths: WRITABLE, ...o,
  });
  const withScript = async (name: string, body: string, files: FixtureFiles = {}): Promise<string> =>
    await fixture.commit({ [`scripts/${name}.sh`]: body, ...files });
  return {
    t, slot, image, fixture, run, withScript,
    cleanup: async () => {
      await destroySlot(project, slot.slotId).catch(() => {});
      await fixture.cleanup();
      await docker(["image", "rm", image], { timeoutMs: 120_000 }).catch(() => {});
      await t.cleanup();
    },
  };
}
