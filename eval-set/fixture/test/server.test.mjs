import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/server.mjs";

async function withApp(fn) {
  const app = createApp();
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((r) => app.close(r));
  }
}

const post = (base, path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("POST /api/tasks creates a task and GET lists it", async () => {
  await withApp(async (base) => {
    const res = await post(base, "/api/tasks", { title: "buy milk" });
    assert.equal(res.status, 201);
    const list = await (await fetch(`${base}/api/tasks`)).json();
    assert.deepEqual(list.map((t) => t.title), ["buy milk"]);
  });
});

test("POST /api/tasks with an empty title is 400", async () => {
  await withApp(async (base) => {
    assert.equal((await post(base, "/api/tasks", { title: "" })).status, 400);
  });
});

test("DELETE of an unknown id is 404", async () => {
  await withApp(async (base) => {
    assert.equal((await fetch(`${base}/api/tasks/7`, { method: "DELETE" })).status, 404);
  });
});

test("the page is served", async () => {
  await withApp(async (base) => {
    const res = await fetch(base + "/");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Taskboard/);
  });
});
