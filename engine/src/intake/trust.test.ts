import assert from "node:assert/strict";
import { test } from "node:test";
import { assessTrust, untrustedEditComment } from "./trust.ts";
import type { TrustSource } from "./trust.ts";
import type { Actor, Approval, Change } from "../tracker/types.ts";

const person = (login: string): Actor => ({ login, person: true });
const T = (n: number) => `2026-12-0${n}T10:00:00Z`;
const WRITERS = new Set(["maint", "owner"]);

function source(changes: Change[], approvals: Approval[], writers: Set<string> = WRITERS) {
  const log: string[] = [];
  const src: TrustSource = {
    provenance: async () => ({ changes, approvals }),
    canWrite: async (login) => (log.push(login), writers.has(login)),
  };
  return { src, log };
}
const label = (at: string, by: Actor | null): Approval => ({ label: "kiln:ready", at, by });

test("(a) text written by a person with write access is trusted, with or without the label", async () => {
  assert.deepEqual(await assessTrust(source([{ at: T(1), by: person("maint") }], [null]).src, "42"), { trusted: true, basis: "written-by-writer" });
});

test("(a) the LAST change decides: a stranger's edit after the maintainer's text is not trusted, a maintainer's edit after a stranger's is", async () => {
  const stranger = person("mallory");
  assert.equal((await assessTrust(source([{ at: T(1), by: person("maint") }, { at: T(2), by: stranger }], [null]).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: stranger }, { at: T(2), by: person("maint") }], [null]).src, "42")).trusted, true);
});

test("a stranger's ticket is trusted when a writer sets the ready label AFTER the last change", async () => {
  const s = source([{ at: T(1), by: person("mallory") }], [label(T(2), person("maint"))]);
  assert.deepEqual(await assessTrust(s.src, "42"), { trusted: true, basis: "labelled-by-writer" });
});

test("a label by a stranger is not an approval, and the label's presence alone is nothing", async () => {
  const v = await assessTrust(source([{ at: T(1), by: person("mallory") }], [label(T(2), person("mallory"))]).src, "42");
  assert.deepEqual(v, { trusted: false, reason: "not-approved-by-writer" });
  assert.deepEqual(await assessTrust(source([{ at: T(1), by: person("mallory") }], [null]).src, "42"), { trusted: false, reason: "not-written-by-writer" });
});

test("an edit by the author after the label withdraws the approval; so does a title-only edit, which is a change like any other", async () => {
  const approved = label(T(2), person("maint"));
  for (const edit of [{ at: T(3), by: person("mallory") }]) {
    assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }, edit], [approved]).src, "42")).trusted, false);
  }
  // title only: the body history is old, the rename is the last change
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }, { at: T(3), by: person("mallory") }], [approved]).src, "42")).trusted, false);
});

test("the label is checked against the last change in the same second: not after means not approved", async () => {
  assert.equal((await assessTrust(source([{ at: T(2), by: person("mallory") }], [label(T(2), person("maint"))]).src, "42")).trusted, false);
});

test("a label removed and set again counts as set by whoever set it last (the adapter hands over that event)", async () => {
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }], [label(T(4), person("mallory"))]).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }], [label(T(4), person("owner"))]).src, "42")).trusted, true);
});

test("a permission lost since is not trusted: it is read now, for the author of the change and for the setter of the label", async () => {
  const lost = new Set<string>();
  assert.equal((await assessTrust(source([{ at: T(1), by: person("maint") }], [null], lost).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }], [label(T(2), person("maint"))], lost).src, "42")).trusted, false);
});

test("a bot, an app, a deleted account and an unreadable time are never trusted, even when the name looks like a writer", async () => {
  const bot: Actor = { login: "maint", person: false };
  assert.equal((await assessTrust(source([{ at: T(1), by: bot }], [null]).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: null }], [null]).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }], [label(T(2), bot)]).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }], [label(T(2), null)]).src, "42")).trusted, false);
  assert.deepEqual(await assessTrust(source([{ at: "yesterday", by: person("maint") }], [null]).src, "42"), { trusted: false, reason: "history-unreadable" });
  assert.deepEqual(await assessTrust(source([], [null]).src, "42"), { trusted: false, reason: "history-unreadable" });
  assert.equal((await assessTrust(source([{ at: T(1), by: person("mallory") }], [label("never", person("maint"))]).src, "42")).trusted, false);
});

test("changes of the same second must all be by writers", async () => {
  assert.equal((await assessTrust(source([{ at: T(1), by: person("maint") }, { at: T(1), by: person("mallory") }], [null]).src, "42")).trusted, false);
  assert.equal((await assessTrust(source([{ at: T(1), by: person("maint") }, { at: T(1), by: person("owner") }], [null]).src, "42")).trusted, true);
});

test("with several ready labels every one must be set by a writer after the last change", async () => {
  const s = (a: Approval[]) => source([{ at: T(1), by: person("mallory") }], a).src;
  assert.equal((await assessTrust(s([label(T(2), person("maint")), label(T(2), person("owner"))]), "42")).trusted, true);
  assert.equal((await assessTrust(s([label(T(2), person("maint")), null]), "42")).trusted, false);
  assert.equal((await assessTrust(s([label(T(2), person("maint")), label(T(2), person("mallory"))]), "42")).trusted, false);
  assert.equal((await assessTrust(s([label(T(2), person("maint")), label(T(0), person("owner"))]), "42")).trusted, false, "one label set before the last change");
  assert.equal((await assessTrust(s([]), "42")).trusted, false, "no label to approve with");
});

test("each account is looked up once per call", async () => {
  const s = source([{ at: T(1), by: person("maint") }, { at: T(1), by: person("maint") }], [null]);
  await assessTrust(s.src, "42");
  assert.deepEqual(s.log, ["maint"]);
});

test("a failure of the source throws: the caller must not read it as trusted, and must not comment", async () => {
  const src: TrustSource = { provenance: async () => { throw new Error("down"); }, canWrite: async () => true };
  await assert.rejects(assessTrust(src, "42"), /down/);
  const src2: TrustSource = { provenance: async () => ({ changes: [{ at: T(1), by: person("maint") }], approvals: [null] }), canWrite: async () => { throw new Error("api"); } };
  await assert.rejects(assessTrust(src2, "42"), /api/);
});

test("the comment about an untrusted edit after the claim carries one marker per content hash", () => {
  const a = untrustedEditComment("h1");
  assert.match(a.marker, /^<!-- kiln:trust-edit [0-9a-f]{16} -->$/);
  assert.ok(a.text.startsWith(a.marker));
  assert.equal(untrustedEditComment("h1").marker, a.marker);
  assert.notEqual(untrustedEditComment("h2").marker, a.marker);
  assert.match(a.text, /keeps working from the text it approved/);
});
