import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_SNAPSHOT_ATTEMPTS, readTicketSnapshot } from "./snapshot.ts";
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
  assert.deepEqual(Object.keys(s).sort(), ["closeTrusted", "closure", "editTrusted", "settled", "textFingerprint", "ticket"]);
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
  assert.deepEqual(open.log, ["get", "canWrite mallory", "get", "closure"], "only the author of the change is looked up: an open ticket has no closer");
});

test("a failure of any read throws: unknown is never trusted and never gone", async () => {
  const a = { ...adapter({ open: true }, []).a, get: async () => { throw new Error("down"); } } as unknown as TrackerAdapter;
  await assert.rejects(readTicketSnapshot(a, "42"), /down/);
});

// A stranger wrote T1. A writer edits the ticket (T2) at the k-th call of the adapter: from then on `get` answers T2 and the
// provenance says "last change by the writer". The text that is trusted must be the text that is used.
function racing(changeAt: number, flipEvery = false) {
  const log: string[] = [];
  let calls = 0;
  let version = 0;
  const tick = (name: string) => {
    calls++;
    log.push(name);
    if (flipEvery ? name === "get" : calls === changeAt) version++;
  };
  const bodyOf = (v: number) => (flipEvery ? `edit ${v}` : v === 0 ? "text by the stranger" : "text by the writer");
  const a = {
    get: async () => (tick("get"), ticketOf({ body: bodyOf(version) })),
    closure: async () => (tick("closure"), { open: true } as TicketClosure),
    provenance: async () => (tick("provenance"), { changes: [{ at: "2026-12-01T10:00:00Z", by: person(version === 0 ? "mallory" : "maint") }], approvals: [null] }),
    canWrite: async (login: string) => (tick(`canWrite ${login}`), login === "maint"),
  } as unknown as TrackerAdapter;
  return { a, log };
}

test("a writer's edit between ANY two calls never lets the stranger's text count as trusted", async () => {
  for (let at = 1; at <= 12; at++) {
    const { a } = racing(at);
    const s = await readTicketSnapshot(a, "42");
    if (s.editTrusted) assert.equal(s.ticket.body, "text by the writer", `change at call ${at}: the trusted verdict belongs to the text that is returned`);
    assert.equal(s.textFingerprint.length, 64);
    assert.equal(s.settled, true, `change at call ${at}: a single edit settles within the attempts`);
  }
});

test("a change in the first attempt is read again and the new text, written by the writer, is trusted", async () => {
  const s = await readTicketSnapshot(racing(2).a, "42");
  assert.deepEqual([s.editTrusted, s.ticket.body, s.settled], [true, "text by the writer", true]);
});

test("a ticket that never holds still is not trusted after the attempts, and says so", async () => {
  const { a, log } = racing(0, true);
  const s = await readTicketSnapshot(a, "42");
  assert.deepEqual([s.editTrusted, s.settled], [false, false]);
  assert.equal(log.filter((c) => c === "provenance").length, MAX_SNAPSHOT_ATTEMPTS);
  assert.equal(s.ticket.body, `edit ${MAX_SNAPSHOT_ATTEMPTS * 2}`, "the last read is returned, so nobody uses an earlier text");
});

test("a label change between the reads counts as a change too", async () => {
  let n = 0;
  const a = {
    ...adapter({ open: true }, ["maint"], person("maint")).a,
    get: async () => ticketOf({ labels: ++n % 2 === 0 ? ["kiln:ready", "kiln:allow-high-risk"] : ["kiln:ready"] }),
  } as unknown as TrackerAdapter;
  assert.equal((await readTicketSnapshot(a, "42")).settled, false);
});
