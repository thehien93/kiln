import assert from "node:assert/strict";
import { test } from "node:test";
import { readTicketSnapshot } from "./snapshot.ts";
import { ticketOf } from "./test-fixtures.ts";
import type { Actor, TicketClosure, TrackerAdapter } from "../tracker/types.ts";

const person = (login: string): Actor => ({ login, person: true });
const closedBy = (by: Actor | null): TicketClosure => ({ open: false, closedAt: "2026-12-05T08:30:01Z", stateReason: "completed", viaCommit: false, closedBy: by });

function adapter(closure: TicketClosure, writers: string[], changeBy = person("mallory")): { a: TrackerAdapter; log: string[] } {
  const log: string[] = [];
  const a = {
    get: async () => (log.push("get"), ticketOf()),
    closure: async () => (log.push("closure"), closure),
    provenance: async () => ({ changes: [{ at: "2026-12-01T10:00:00Z", by: changeBy }], approvals: [null] }),
    canWrite: async (login: string) => (log.push(`canWrite ${login}`), writers.includes(login)),
  } as unknown as TrackerAdapter;
  return { a, log };
}

test("the snapshot gives the ticket, its closure and both trust answers in the Reconciler's shape", async () => {
  const { a } = adapter(closedBy(person("maint")), ["maint"]);
  const s = await readTicketSnapshot(a, "42");
  assert.deepEqual(Object.keys(s).sort(), ["closeTrusted", "closure", "editTrusted", "ticket"]);
  assert.equal(s.editTrusted, false, "the text is a stranger's");
  assert.equal(s.closeTrusted, true);
  assert.equal((await readTicketSnapshot(adapter(closedBy(person("maint")), ["maint"], person("maint")).a, "42")).editTrusted, true);
});

test("a closer who is a stranger, a bot, unknown or has lost write access is not trusted; an open ticket has no trusted closer", async () => {
  assert.equal((await readTicketSnapshot(adapter(closedBy(person("mallory")), ["maint"]).a, "42")).closeTrusted, false);
  assert.equal((await readTicketSnapshot(adapter(closedBy({ login: "maint", person: false }), ["maint"]).a, "42")).closeTrusted, false);
  assert.equal((await readTicketSnapshot(adapter(closedBy(null), ["maint"]).a, "42")).closeTrusted, false);
  const open = adapter({ open: true }, ["maint"]);
  assert.equal((await readTicketSnapshot(open.a, "42")).closeTrusted, false);
  assert.deepEqual(open.log, ["get", "closure"].concat(open.log.filter((l) => l.startsWith("canWrite"))).slice(0, 2), "no permission lookup for a closer that does not exist");
});

test("a failure of any read throws: unknown is never trusted and never gone", async () => {
  const a = { ...adapter({ open: true }, []).a, get: async () => { throw new Error("down"); } } as unknown as TrackerAdapter;
  await assert.rejects(readTicketSnapshot(a, "42"), /down/);
});
