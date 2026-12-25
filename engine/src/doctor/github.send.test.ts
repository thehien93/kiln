import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { createGithubClient } from "./github.ts";

type Seen = { method: string; path: string; body: string; type: string | undefined };
const seen: Seen[] = [];
let answer: { status: number; body: string } = { status: 200, body: "{}" };
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    seen.push({ method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString(), type: req.headers["content-type"] });
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(answer.body);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
server.unref();
after(() => { server.closeAllConnections(); server.close(); });
const client = createGithubClient({ token: "t".repeat(40), apiBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, timeoutMs: 5000 });

/** Status and body: the `date` header is checked where it is used. */
const sb = (r: { status: number; body: unknown }) => ({ status: r.status, body: r.body });

test("every verb the tracker adapter uses reaches GitHub over real HTTP; a write with no body sends no body", async () => {
  answer = { status: 200, body: '{"ok":1}' };
  seen.length = 0;
  assert.deepEqual(sb(await client.get("/repos/a/b/issues/1")), { status: 200, body: { ok: 1 } });
  assert.deepEqual(sb(await client.send("POST", "/repos/a/b/issues/1/comments", { body: "x" })), { status: 200, body: { ok: 1 } });
  assert.deepEqual(sb(await client.send("PATCH", "/repos/a/b/issues/1", { state: "closed" })), { status: 200, body: { ok: 1 } });
  assert.deepEqual(sb(await client.send("DELETE", "/repos/a/b/issues/1/labels/x")), { status: 200, body: { ok: 1 } });
  assert.deepEqual(seen.map((s) => [s.method, s.body, s.type]), [
    ["GET", "", undefined], ["POST", '{"body":"x"}', "application/json"], ["PATCH", '{"state":"closed"}', "application/json"], ["DELETE", "", undefined],
  ]);
});

test("a DELETE answered with 204 and an empty body is a status with no body, not an error", async () => {
  answer = { status: 204, body: "" };
  const r = await client.send("DELETE", "/repos/a/b/issues/1/labels/x");
  assert.deepEqual(sb(r), { status: 204, body: undefined });
  answer = { status: 200, body: "" };
  assert.deepEqual(sb(await client.send("DELETE", "/repos/a/b/issues/1/labels/y")), { status: 200, body: undefined });
});
