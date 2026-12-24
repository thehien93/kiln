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
    provenance: async () => (log.push("provenance"), { changes: [{ at: "2026-12-01T10:00:00Z", by: changeBy }], approvals: [null] }),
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
  assert.deepEqual(open.log, ["provenance", "canWrite mallory", "get", "provenance", "canWrite mallory", "closure"], "only the author of the change is looked up: an open ticket has no closer");
});

test("a failure of any read throws: unknown is never trusted and never gone", async () => {
  const a = { ...adapter({ open: true }, []).a, get: async () => { throw new Error("down"); } } as unknown as TrackerAdapter;
  await assert.rejects(readTicketSnapshot(a, "42"), /down/);
});

// A model of a ticket whose text and history change under the reader. Every body ends with the login of its author, so
// "the text was written by a writer" can be read off the text that comes back.
type Edit = "writer" | "stranger" | "revoke";
function model(start: "writer" | "stranger", script: ReadonlyMap<number, Edit[]>) {
  let n = 0;
  let calls = 0;
  const writers = new Set(["maint"]);
  const history: { at: string; by: Actor }[] = [];
  let body = "";
  const write = (login: string) => {
    n++;
    body = `text of ${login}`;
    history.push({ at: new Date(Date.UTC(2026, 11, 1, 10, 0, n)).toISOString(), by: person(login) });
  };
  write(start === "writer" ? "maint" : "mallory");
  const step = () => {
    calls++;
    for (const e of script.get(calls) ?? []) {
      if (e === "writer") write("maint");
      else if (e === "stranger") write("mallory");
      else writers.delete("maint");
    }
  };
  const a = {
    get: async () => (step(), ticketOf({ body })),
    closure: async () => (step(), { open: true } as TicketClosure),
    provenance: async () => (step(), { changes: [...history], approvals: [null] }),
    canWrite: async (login: string) => (step(), writers.has(login)),
  } as unknown as TrackerAdapter;
  return { a };
}

test("generated: whatever changes or is taken back between ANY two calls, a trusted text is the version written by the checked author", async () => {
  const kinds: Edit[] = ["writer", "stranger", "revoke"];
  const positions = Array.from({ length: 14 }, (_, i) => i + 1);
  let runs = 0;
  let trustedRuns = 0;
  for (const start of ["writer", "stranger"] as const) {
    for (const k1 of positions) for (const e1 of kinds) {
      for (const k2 of [0, ...positions.filter((k) => k >= k1)]) for (const e2 of k2 === 0 ? [e1] : kinds) {
        const script = new Map<number, Edit[]>([[k1, [e1]]]);
        if (k2 !== 0) script.set(k2, [...(script.get(k2) ?? []), e2]);
        const { a } = model(start, script);
        const s = await readTicketSnapshot(a, "42");
        runs++;
        const why = `${start}, ${e1}@${k1}, ${e2}@${k2}`;
        if (s.editTrusted) {
          trustedRuns++;
          assert.equal(s.ticket.body, "text of maint", `${why}: trusted text must be the writer's`);
          assert.equal(s.settled, true, why);
          const lostInTime = (e1 === "revoke" && k1 <= 5) || (e2 === "revoke" && k2 !== 0 && k2 <= 5);
          assert.ok(!lostInTime, `${why}: a permission lost during the read is not trusted`);
        }
      }
    }
  }
  assert.ok(runs > 1000 && trustedRuns > 50, `${runs} runs, ${trustedRuns} trusted`);
});

test("the attack in one line: stranger A, writer B, the history is read, the stranger writes A again", async () => {
  // calls: provenance(1) canWrite(2) get(3) provenance(4) ...: the writer edits before call 1 is answered, the stranger edits back before the read of the text
  const { a } = model("stranger", new Map<number, Edit[]>([[1, ["writer"]], [3, ["stranger"]]]));
  const s = await readTicketSnapshot(a, "42");
  assert.equal(s.editTrusted, false);
  assert.equal(s.ticket.body, "text of mallory");
});

test("a ticket that never holds still is not trusted after the attempts, and says so", async () => {
  const script = new Map<number, Edit[]>(Array.from({ length: 40 }, (_, i) => [i + 1, ["writer" as Edit]] as [number, Edit[]]));
  const s = await readTicketSnapshot(model("writer", script).a, "42");
  assert.deepEqual([s.editTrusted, s.settled], [false, false]);
});

test("a stable ticket reads the history, the text, the history again, in that order, then the closure", async () => {
  const { a, log } = adapter({ open: true }, ["maint"], person("maint"));
  await readTicketSnapshot(a, "42");
  assert.deepEqual(log, ["provenance", "canWrite maint", "get", "provenance", "canWrite maint", "closure"]);
});

test("one more change by the same author in the same second still differs: the number of changes counts", async () => {
  let reads = 0;
  const a = {
    get: async () => ticketOf(),
    closure: async () => ({ open: true }) as TicketClosure,
    provenance: async () => {
      reads++;
      const same = { at: "2026-12-01T10:00:00Z", by: person("maint") };
      return { changes: reads === 2 ? [same, same] : [same], approvals: [null] };
    },
    canWrite: async () => true,
  } as unknown as TrackerAdapter;
  const s = await readTicketSnapshot(a, "42");
  assert.equal(reads, 4, "the first attempt was thrown away and read again");
  assert.deepEqual([s.editTrusted, s.settled], [false, false].map(() => true));
});
