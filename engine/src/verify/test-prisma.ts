import { readFileSync } from "node:fs";
import type { FixtureFiles } from "./test-fixture.ts";
import { pnpmProject } from "./test-pnpm.ts";

// Test support, not production code: the Prisma fixture of decision D3 (prisma comes from the registry inside the fixture only; it is not a
// dependency of the engine). Used by the verify test and by the loop test of workspace.services.
export const PRISMA = "7.10.1";
export const MAKEFILE = `${readFileSync(new URL("../../../kit/templates/Makefile", import.meta.url), "utf8")}
INSTALL_CMD = pnpm install --frozen-lockfile --ignore-scripts --store-dir node_modules/.pnpm-store
GENERATE_CMD = pnpm exec prisma generate && pnpm exec prisma migrate deploy
`;

export function prismaProject(): FixtureFiles {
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

