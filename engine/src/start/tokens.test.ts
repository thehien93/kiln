import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DEFAULT_PERMISSIONS } from "../publish/index.ts";
import { PUBLISH_PERMISSIONS, TRACKER_PERMISSIONS, tokenProviders } from "./tokens.ts";

// A fake GitHub that hands out installation tokens with the permissions that were asked for, and enforces them per route.
const NEEDS: [RegExp, string][] = [[/^\/repos\/o\/n\/issues/, "issues"], [/^\/repos\/o\/n\/pulls/, "pull_requests"], [/^\/o\/n\.git\/git-receive-pack/, "contents"]];
const granted = new Map<string, Record<string, string>>();
const asked: Record<string, string>[] = [];
let server: Server;
let base = "";
let n = 0;

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(req.url ?? "")) {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { permissions: Record<string, string> };
        asked.push(body.permissions);
        const token = `ghs_${String(++n).padStart(8, "0")}ABCDEFGHIJKLMNOPQRSTUVWXYZ01`;
        granted.set(token, body.permissions);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repository_selection: "selected", repositories: [{ full_name: "o/n" }], permissions: { ...body.permissions, metadata: "read" } }));
        return;
      }
      const token = /^Bearer (.+)$/.exec(String(req.headers.authorization))?.[1] ?? "";
      const need = NEEDS.find(([re]) => re.test(req.url ?? ""))?.[1];
      const has = granted.get(token) ?? {};
      const ok = need === undefined || (has[need] === "write" || (has[need] === "read" && req.method === "GET"));
      res.writeHead(ok ? 200 : 403, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server.close(); });

function providers() {
  const dir = mkdtempSync(join(tmpdir(), "kiln-tok-"));
  const keyFile = join(dir, "app.pem");
  writeFileSync(keyFile, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  return tokenProviders({ app: { appId: "123", keyFile, installationId: "456" }, repository: "o/n", clock: () => new Date(), apiBaseUrl: base });
}
const call = async (token: string, path: string, method = "GET"): Promise<number> => (await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } })).status;

test("the tracker asks for issues only, publishing for its four, and neither is the default of the publisher", async () => {
  asked.length = 0;
  const p = providers();
  await p.tracker.getToken();
  await p.publish.getToken();
  assert.deepEqual(asked, [{ issues: "write" }, { contents: "write", pull_requests: "write", checks: "read", statuses: "read" }]);
  assert.deepEqual(TRACKER_PERMISSIONS, { issues: "write" });
  assert.notDeepEqual(TRACKER_PERMISSIONS, DEFAULT_PERMISSIONS);
  assert.deepEqual(PUBLISH_PERMISSIONS, DEFAULT_PERMISSIONS, "the written-out list equals today's default");
});

test("on the fake GitHub: the publishing token gets 403 on issues, and the tracker token gets 403 on a push and on pull requests", async () => {
  const p = providers();
  const t = (await p.tracker.getToken()).token;
  const w = (await p.publish.getToken()).token;
  assert.equal(await call(w, "/repos/o/n/issues/1/comments", "POST"), 403);
  assert.equal(await call(t, "/repos/o/n/issues/1/comments", "POST"), 200);
  assert.equal(await call(t, "/o/n.git/git-receive-pack", "POST"), 403);
  assert.equal(await call(t, "/repos/o/n/pulls", "POST"), 403);
  assert.equal(await call(w, "/o/n.git/git-receive-pack", "POST"), 200);
  assert.equal(await call(w, "/repos/o/n/pulls", "POST"), 200);
});

test("a missing key file is an error that names the file", () => {
  assert.throws(() => tokenProviders({ app: { appId: "1", keyFile: "/nonexistent/key.pem", installationId: "2" }, repository: "o/n", clock: () => new Date() }), /key\.pem/);
});
