import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import { passingChecks } from "./test-fixture.ts";
import { MAKEFILE, prismaProject } from "./test-prisma.ts";

// I11, Prisma project (spec 7.4): `prisma generate` runs at verify time (the checkout is read-only, so it writes
// into writable_paths), the migrations are applied to a fresh database, and the app starts against it.
// D3 approves `prisma` from the registry inside this fixture only: it is not a dependency of the engine, and the
// lockfile below is written by pnpm from the registry at test time (metadata only; nothing of Prisma runs on the host).
let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv({}, { allowlist: ["registry.npmjs.org:443", "binaries.prisma.sh:443"], database: true }); }, { timeout: 25 * 60_000 });
after(async () => {
  const id = e.t.id;
  await e.cleanup();
  assert.deepEqual(await leftovers(id), [], "nothing labelled kiln.test=<id> may be left behind");
});

describe("I11: a Prisma project verifies, and its app starts against a fresh, migrated database", () => {
  test("install from the registry, prisma generate and migrate deploy at verify time, then the app answers with the migrated row", async () => {
    const tiers = { ...(passingChecks()["tiers"] as object), V3: { commands: [["node", "--no-warnings", "check/app-check.mjs"]] } };
    const sha = await e.fixture.commit({ ...prismaProject(), Makefile: MAKEFILE }, { ...passingChecks(), tiers });
    const run = async (): Promise<Awaited<ReturnType<VerifyEnv["run"]>>> => await e.run({
      sha, database: true, dependencyPaths: ["node_modules"], writablePaths: ["generated", "node_modules/.cache", "test-results", ".cache"],
      installTimeoutMs: 8 * 60_000, rebuildTimeoutMs: 8 * 60_000, rebuild: { manager: "pnpm", packages: ["@prisma/engines", "prisma"] }, commands: { setupInstall: "make -f Makefile setup-install", verify: "scripts/verify" },
    });
    // No retry: a failure shows its own message and the proxy's log (L117), so a broken download is seen and not hidden.
    const failure = async (r: Awaited<ReturnType<VerifyEnv["run"]>>): Promise<string> =>
      `${r.stage}: ${r.reason}\n${r.logTail}\n${JSON.stringify(r.briefResult)}\nproxy log:\n${await docker(["logs", "--tail", "60", e.slot.proxy.name], { timeoutMs: 120_000 }).catch((err: unknown) => String(err))}`;
    const first = await run();
    assert.equal(first.outcome, "passed", first.outcome === "passed" ? "" : await failure(first));
    assert.equal(first.integrity, undefined);
    // A second run gets another fresh database: the migration is applied again and the app still sees exactly one row.
    const second = await run();
    assert.equal(second.outcome, "passed", second.outcome === "passed" ? "" : await failure(second));
    const left = (await docker(["exec", e.slot.db.name, "psql", "-X", "-A", "-t", "-U", "postgres", "-d", "postgres", "-c", "select datname from pg_database"], { timeoutMs: 120_000 })).split("\n").filter((d) => d.startsWith("run_") && d !== "runner");
    assert.deepEqual(left, []);
  });
});
