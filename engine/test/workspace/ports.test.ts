import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlot, GRADER_LANE, gradingEnv, openSlot, portFor, slotPorts } from "../../src/workspace/index.ts";
import type { RunDatabase, WorkspaceError } from "../../src/workspace/index.ts";

const invalid = (e: unknown): boolean => (e as WorkspaceError).code === "INVALID_SPEC";

test("ports: base + slot*10, deterministic, lane 1 is next to lane 0", () => {
  assert.equal(portFor(3000, 0), 3000);
  assert.equal(portFor(3000, 7), 3070);
  assert.equal(portFor(3000, 7), portFor(3000, 7));
  assert.equal(portFor(3000, 7, GRADER_LANE), 3071);
  assert.deepEqual(slotPorts({ app: 3000, api: 4005 }, 2), { app: 3020, api: 4025 });
});

test("ports: different slots never share a port, in either lane", () => {
  const seen = new Set<number>();
  for (let slot = 0; slot < 50; slot++) for (const lane of [0, 1]) {
    const p = portFor(3000, slot, lane);
    assert.ok(!seen.has(p), `port ${p} given twice`);
    seen.add(p);
  }
});

test("ports: out of range or non-integer input is INVALID_SPEC", () => {
  const cases: Array<[number, number, number?]> = [[80, 0], [3000, -1], [3000, 1.5], [65535, 1], [3000, 0, 10], [3000, 0, -1], [Number.NaN, 0], [3000, 7000]];
  for (const [b, s, l] of cases) assert.throws(() => portFor(b, s, l), invalid, JSON.stringify([b, s, l]));
  assert.throws(() => slotPorts({ a: 3000, b: 3010 }, 0), invalid, "bases a multiple of 10 apart collide in a later slot");
  assert.throws(() => slotPorts({ app: 3000, ws: 3001 }, 0), invalid, "the runner's ws would be the grader's app");
  assert.throws(() => slotPorts({ app: 3001, ws: 3000 }, 0), invalid);
  assert.throws(() => slotPorts({ app: 3000, ws: 3009 }, 0), invalid, "ws lane 1 of slot n-1 is app lane 0 of slot n");
});

test("createSlot rejects bad ports before docker is called", async () => {
  const base = { projectId: "p", slotId: "s", mirrorPath: "/nope", env: {}, allowlist: [], bin: "/nonexistent/docker" };
  await assert.rejects(createSlot({ ...base, ports: { app: 3000 } }), invalid);
  await assert.rejects(createSlot({ ...base, slotIndex: 1 }), invalid);
  await assert.rejects(createSlot({ ...base, ports: { app: 80 }, slotIndex: 1 }), invalid);
});

test("gradingEnv: grader port, the fresh DATABASE_URL, and NO_PROXY with the db and app aliases in both cases", () => {
  const slot = { ...openSlot("p", "s"), graderPorts: { app: 3031 } };
  const db: RunDatabase = { name: "run_x", user: "u_run_x", url: "postgres://u:p@db:5432/run_x", drop: async () => {} };
  const env = gradingEnv(slot, db);
  assert.equal(env["PORT"], "3031");
  assert.equal(env["DATABASE_URL"], db.url);
  for (const k of ["NO_PROXY", "no_proxy"]) assert.equal(env[k], "localhost,127.0.0.1,db,app");
  assert.throws(() => gradingEnv(openSlot("p", "s"), db), invalid);
});

test("ports: every (name, slot, lane) triple of an accepted base set gets its own port, for every base gap", () => {
  for (let gap = 0; gap < 25; gap++) {
    const bases = { app: 3000, ws: 3000 + gap };
    let accepted = true;
    try { slotPorts(bases, 0); } catch { accepted = false; }
    const owner = new Map<number, string>();
    let clash = false;
    for (const [name, b] of Object.entries(bases)) for (let slot = 0; slot < 30; slot++) for (const lane of [0, 1]) {
      const p = portFor(b, slot, lane);
      if (owner.has(p)) clash = true;
      owner.set(p, `${name}/${slot}/${lane}`);
    }
    assert.equal(accepted, !clash, `gap ${gap}: accepted=${accepted} but real clash=${clash}`);
  }
});
