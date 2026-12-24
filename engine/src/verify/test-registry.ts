import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Test fixture, not production code: a registry on 127.0.0.1 that serves tarballs built here, so a real pnpm or npm installs them with no network. */
export interface Pkg {
  name: string;
  version: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
}

export interface Registry {
  url: string;
  close(): Promise<void>;
}

/** A postinstall script that appends `label;` to the file named by $KILN_PROBE_LOG: a test reads it to see which scripts ran. Single quotes only, so it survives sh and JSON. */
export const marker = (label: string): Record<string, string> => ({ postinstall: `node -e "require('fs').appendFileSync(process.env.KILN_PROBE_LOG,'${label};')"` });

const SCRIPT_KEYS = ["preinstall", "install", "postinstall"];

function tarball(p: Pkg): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "kiln-tgz-"));
  try {
    mkdirSync(join(dir, "package"));
    writeFileSync(join(dir, "package", "package.json"), JSON.stringify({ name: p.name, version: p.version, ...(p.scripts ? { scripts: p.scripts } : {}), ...(p.dependencies ? { dependencies: p.dependencies } : {}) }));
    writeFileSync(join(dir, "package", "index.js"), "module.exports = 1;\n");
    execFileSync("tar", ["-C", dir, "-czf", join(dir, "p.tgz"), "package"]);
    return readFileSync(join(dir, "p.tgz"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function startRegistry(pkgs: readonly Pkg[]): Promise<Registry> {
  const byName = new Map<string, Pkg[]>();
  for (const p of pkgs) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  const tgz = new Map<string, Buffer>(pkgs.map((p) => [`${p.name}@${p.version}`, tarball(p)]));
  let origin = "";
  const packument = (name: string, list: readonly Pkg[]): unknown => ({
    name, "dist-tags": { latest: list[list.length - 1]!.version },
    versions: Object.fromEntries(list.map((p) => {
      const t = tgz.get(`${p.name}@${p.version}`)!;
      return [p.version, {
        name: p.name, version: p.version, ...(p.scripts ? { scripts: p.scripts } : {}), ...(p.dependencies ? { dependencies: p.dependencies } : {}),
        ...(SCRIPT_KEYS.some((k) => p.scripts?.[k] !== undefined) ? { hasInstallScript: true } : {}),
        dist: { tarball: `${origin}/-/${encodeURIComponent(`${p.name}@${p.version}`)}.tgz`, shasum: createHash("sha1").update(t).digest("hex"), integrity: `sha512-${createHash("sha512").update(t).digest("base64")}` },
      }];
    })),
  });
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]!.slice(1));
    const file = path.startsWith("-/") ? tgz.get(path.slice(2, -4)) : undefined;
    const list = byName.get(path);
    if (file !== undefined) res.writeHead(200, { "content-type": "application/octet-stream" }).end(file);
    else if (list !== undefined) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(packument(path, list)));
    else res.writeHead(404).end("{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("registry has no port");
  origin = `http://127.0.0.1:${addr.port}`;
  return { url: origin, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}
