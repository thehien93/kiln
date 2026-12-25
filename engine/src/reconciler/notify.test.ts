import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { noticeLines } from "../cli/status-notices.ts";
import { MAX_NOTICES_PER_KIND, MAX_NOTICE_TEXT_BYTES, Store, StoreError, listNotices, recordNotice } from "../store/index.ts";
import { humanNotifier } from "./notify.ts";
import { PROJECT, rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";
import type { Quarantined } from "./types.ts";

const redact = (t: string): string => t.replace(/SECRET-[A-Z0-9]{12}/g, "[redacted]");

function world() {
  const r = rig();
  const n = humanNotifier({ store: r.store, project: PROJECT, redact });
  r.deps.signal = n.signal;
  const mem = r.quarantine;
  // The pool of the rig writes to its own list; the duty reads the same list through this wrapper.
  const quarantine = { list: () => mem.list(), add: (x: Quarantined) => mem.add(x), markReported: (id: string, at: string) => mem.markReported(id, at), noteRetry: (a: string, b: string, _c: string) => mem.noteRetry(a, b), remove: (id: string) => mem.remove(id) };
  r.deps.slots = { ...r.deps.slots, quarantine, notifyHuman: n.notifyHuman };
  return { r, n, quarantine };
}
const q = (over: Partial<Quarantined> = {}): Quarantined => ({ slotId: "s0", taskId: null, leftover: ["network x"], error: "busy", at: "2026-01-01T00:00:00.000Z", reportedAt: null, clearedAt: null, retriedAt: null, ...over });

test("a quarantined slot reaches a person through the real tick, and a crash after the notice and before the duty's own record writes it again as the same row", async () => {
  const w = world();
  w.r.state.slots = ["s0"];
  w.r.state.destroyFails = true;
  // The duty records "reported" after notifyHuman: make that record fail once, as a crash between the two does.
  let crash = true;
  const real = w.quarantine.markReported;
  w.r.deps.slots.quarantine = { ...w.quarantine, markReported: (id, at) => { if (crash) { crash = false; throw new Error("died"); } real(id, at); } };
  const t1 = await reconcileTick(w.r.deps);
  assert.ok(t1.findings.some((f) => f.phase === "slots" && f.code === "error"));
  const after1 = listNotices(w.r.store, PROJECT).notices;
  assert.deepEqual(after1.map((x) => [x.kind, x.count]), [["quarantine", 1]], "told before the crash");
  await reconcileTick(w.r.deps);
  const after2 = listNotices(w.r.store, PROJECT).notices;
  assert.deepEqual(after2.map((x) => [x.kind, x.count]), [["quarantine", 2]], "told again, one row");
  await reconcileTick(w.r.deps);
  assert.equal(listNotices(w.r.store, PROJECT).notices[0]?.count, 2, "reported now: no more calls");
  w.r.cleanup();
});

test("kiln status shows the notice, cleaned, with a count; an older database without the table shows nothing and does not fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-notice-"));
  const store = Store.open(join(dir, "kiln.sqlite"), { clock: () => new Date(0) });
  const n = humanNotifier({ store, project: PROJECT, redact });
  n.notifyHuman(q({ error: "\u001b[31mbad\u001b[0m SECRET-ABCDEFGHIJKL", leftover: ["a", "b", "c", "d", "e", "f", "g"] }));
  n.notifyHuman(q());
  store.close();
  const db = new DatabaseSync(join(dir, "kiln.sqlite"), { readOnly: true });
  const text = noticeLines(db).join("\n");
  assert.match(text, /\[proj\] quarantine/);
  assert.ok(!text.includes("\u001b") && !text.includes("SECRET"));
  assert.match(text, /and 2 more/);
  db.exec("PRAGMA query_only = ON");
  db.close();
  const bare = new DatabaseSync(":memory:");
  assert.deepEqual(noticeLines(bare), []);
  bare.close();
  rmSync(dir, { recursive: true, force: true });
});

test("`kiln status` prints the notice end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-notice-"));
  const store = Store.open(join(dir, "kiln.sqlite"), { clock: () => new Date("2026-12-06T12:00:00Z") });
  humanNotifier({ store, project: PROJECT, redact }).signal({ kind: "revert-cap", command: "kiln reverts" });
  store.close();
  const out: string[] = [];
  const code = await runCli(["status", "--home", dir], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) }, { env: {}, cwd: "/nowhere", clock: () => new Date("2026-12-06T12:00:00Z") });
  assert.equal(code, 0, out.join(""));
  assert.match(out.join(""), /Notices for a person[\s\S]*revert-cap[\s\S]*Run: kiln reverts/);
  rmSync(dir, { recursive: true, force: true });
  void renameSync;
});

test("the text of a notice is sanitized, redacted and only then cut in bytes: a secret that straddles the cut is gone", () => {
  const w = world();
  const filler = "x".repeat(MAX_NOTICE_TEXT_BYTES - 150);
  w.n.notifyHuman(q({ error: `${filler}SECRET-ABCDEFGHIJKL` }));
  const text = listNotices(w.r.store, PROJECT).notices[0]!.text;
  assert.ok(!text.includes("SECRET"));
  assert.ok(Buffer.byteLength(text) <= MAX_NOTICE_TEXT_BYTES);
  w.r.cleanup();
});

test("the write itself refuses text that was not cleaned, an unknown kind and a long key", () => {
  const w = world();
  const ok = { project: PROJECT, kind: "quarantine" as const, key: "k", text: "fine" };
  assert.throws(() => recordNotice(w.r.store, { ...ok, text: "bad \u001b[31m" }), StoreError);
  assert.throws(() => recordNotice(w.r.store, { ...ok, text: "x".repeat(MAX_NOTICE_TEXT_BYTES + 1) }), StoreError);
  assert.throws(() => recordNotice(w.r.store, { ...ok, kind: "made-up" as never }), StoreError);
  assert.throws(() => recordNotice(w.r.store, { ...ok, key: "k".repeat(201) }), StoreError);
  assert.equal(recordNotice(w.r.store, ok), true);
  assert.equal(recordNotice(w.r.store, ok), false, "a repeat is not new");
  w.r.cleanup();
});

test("an attacker who fills the unmatched-revert notices cannot push out the quarantine notice, and the list says that older ones were replaced", () => {
  const w = world();
  w.n.notifyHuman(q());
  for (let i = 0; i < MAX_NOTICES_PER_KIND + 50; i++) w.n.signal({ kind: "revert-unmatched", target: `sha:${i.toString(16).padStart(40, "0")}` });
  const all = listNotices(w.r.store, PROJECT, 200);
  assert.equal(all.notices.filter((x) => x.kind === "revert-unmatched").length, MAX_NOTICES_PER_KIND);
  assert.equal(all.notices.filter((x) => x.kind === "quarantine").length, 1);
  assert.equal(all.dropped, 50);
  assert.ok(all.notices.some((x) => x.key.endsWith((MAX_NOTICES_PER_KIND + 49).toString(16).padStart(40, "0"))), "the newest are kept");
  assert.ok(!all.notices.some((x) => x.key === `revert-unmatched:sha:${"0".repeat(40)}`), "the oldest went");
  w.r.cleanup();
});
