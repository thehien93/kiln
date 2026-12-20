import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers } from "../../test/workspace/docker-helpers.ts";
import { setupVerifyEnv } from "./test-docker.ts";
import type { VerifyEnv } from "./test-docker.ts";
import { passingChecks } from "./test-fixture.ts";
import type { FixtureFiles } from "./test-fixture.ts";
import { pnpmProject } from "./test-pnpm.ts";

// I11, Prisma project (spec 7.4): `prisma generate` runs at verify time (the checkout is read-only, so it writes
// into writable_paths), the migrations are applied to a fresh database, and the app starts against it.
// D3 approves `prisma` from the registry inside this fixture only: it is not a dependency of the engine, and the
// lockfile below is written by pnpm from the registry at test time (metadata only; nothing of Prisma runs on the host).
const PRISMA = "7.10.1";
const MAKEFILE = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}
INSTALL_CMD = pnpm install --frozen-lockfile --ignore-scripts --store-dir node_modules/.pnpm-store
GENERATE_CMD = pnpm exec prisma generate && pnpm exec prisma migrate deploy
`;

function project(): FixtureFiles {
  const files: Record<string, string> = {
    "prisma/schema.prisma": 'generator client {\n  provider = "prisma-client"\n  output = "../generated/prisma"\n  importFileExtension = "ts"\n  moduleFormat = "esm"\n  runtime = "nodejs"\n}\n\ndatasource db {\n  provider = "postgresql"\n}\n\nmodel Item {\n  id Int @id @default(autoincrement())\n  name String\n}\n',
    "prisma.config.ts": 'import { defineConfig, env } from "prisma/config";\n\nexport default defineConfig({\n  schema: "prisma/schema.prisma",\n  migrations: { path: "prisma/migrations" },\n  datasource: { url: env("DATABASE_URL") },\n});\n',
    "prisma/migrations/migration_lock.toml": 'provider = "postgresql"\n',
    "prisma/migrations/20260101000000_init/migration.sql": 'CREATE TABLE "Item" ("id" SERIAL NOT NULL, "name" TEXT NOT NULL, CONSTRAINT "Item_pkey" PRIMARY KEY ("id"));\nINSERT INTO "Item" ("name") VALUES (\'seeded\');\n',
    "app.mjs": 'import { createServer } from "node:http";\nimport { PrismaPg } from "@prisma/adapter-pg";\nimport { PrismaClient } from "./generated/prisma/client.ts";\nconst prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });\ncreateServer(async (_req, res) => {\n  res.end(JSON.stringify({ items: await prisma.item.count() }));\n}).listen(3000, () => console.log("listening"));\n',
    "check/app-check.mjs": [
      'import { spawn } from "node:child_process";',
      'const app = spawn(process.execPath, ["--no-warnings", "app.mjs"], { stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL } });',
      'let ok = false;',
      'for (let i = 0; i < 150 && !ok; i++) {',
      '  try { const r = await fetch("http://127.0.0.1:3000/"); ok = (await r.json()).items === 1; } catch { await new Promise((res) => setTimeout(res, 200)); }',
      '}',
      'app.kill("SIGKILL");',
      'console.log(ok ? "app answered with the migrated row" : "app did not answer with the migrated row");',
      'process.exit(ok ? 0 : 1);',
    ].join("\n") + "\n",
  };
  return pnpmProject(files, {
    name: "prisma-fixture", version: "1.0.0", private: true, type: "module",
    dependencies: { "@prisma/adapter-pg": PRISMA, "@prisma/client": PRISMA, pg: "^8.16.0" }, devDependencies: { prisma: PRISMA },
  });
}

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
    const sha = await e.fixture.commit({ ...project(), Makefile: MAKEFILE }, { ...passingChecks(), tiers });
    const once = async (): Promise<Awaited<ReturnType<VerifyEnv["run"]>>> => await e.run({
      sha, database: true, dependencyPaths: ["node_modules"], writablePaths: ["generated", "node_modules/.cache", "test-results", ".cache"],
      installTimeoutMs: 8 * 60_000, rebuildTimeoutMs: 8 * 60_000, rebuild: { manager: "pnpm", packages: ["@prisma/engines", "prisma"] }, commands: { setupInstall: "make -f Makefile setup-install", verify: "scripts/verify" },
    });
    // The engine download of @prisma/engines (binaries.prisma.sh) sometimes breaks off (ECONNRESET "aborted", seen once on CI, and it passed on the
    // rerun of the same commit). Only that one shape is tried again, at most twice more, and only at the rebuild stage: any other failure,
    // or a third break, fails the test with the proxy's own log, so a real fault is never hidden. Production does not do this: see index.ts.
    let attempts = 0;
    let proxyLog = "";
    const run = async (): Promise<Awaited<ReturnType<VerifyEnv["run"]>>> => {
      for (let attempt = 1; ; attempt++) {
        const r = await once();
        const broke = r.outcome === "failed" && r.stage === "rebuild" && /@prisma\/engines postinstall[\s\S]*ECONNRESET/.test(r.logTail);
        if (!broke || attempt === 3) {
          attempts = attempt;
          if (r.outcome !== "passed") proxyLog = await docker(["logs", "--tail", "60", e.slot.proxy.name]).catch((err: unknown) => String(err));
          return r;
        }
        process.stderr.write(`prisma engine download broke off (attempt ${attempt}); trying again\n`);
      }
    };
    const first = await run();
    assert.equal(first.outcome, "passed", `${first.stage}: ${first.reason} (attempt ${attempts})\n${first.logTail}\n${JSON.stringify(first.briefResult)}\nproxy log:\n${proxyLog}`);
    assert.equal(first.integrity, undefined);
    // A second run gets another fresh database: the migration is applied again and the app still sees exactly one row.
    const second = await run();
    assert.equal(second.outcome, "passed", `${second.stage}: ${second.reason} (attempt ${attempts})\n${second.logTail}\nproxy log:\n${proxyLog}`);
    const left = (await docker(["exec", e.slot.db.name, "psql", "-X", "-A", "-t", "-U", "postgres", "-d", "postgres", "-c", "select datname from pg_database"])).split("\n").filter((d) => d.startsWith("run_") && d !== "runner");
    assert.deepEqual(left, []);
  });
});
