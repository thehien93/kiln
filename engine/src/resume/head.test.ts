import assert from "node:assert/strict";
import { after, test } from "node:test";
import { runGit } from "../git/index.ts";
import { commitFiles } from "../git/test-helpers.ts";
import { takeHead } from "./head.ts";
import type { Step } from "./head.ts";
import { BRANCH, REF, dropWorld, headWorld, person, tip } from "./testkit.ts";
import type { World } from "./testkit.ts";

const aws = ["AKIA", "ABCDEFGH", "12345678"].join("");
const worlds: World[] = [];
after(async () => { for (const w of worlds) await dropWorld(w); });
const world = async (): Promise<World> => { const w = await headWorld(); worlds.push(w); return w; };

test("criterion 3: the person's head is fetched into engine.git as the task branch; the steps run in the order that makes a kill safe; no temporary ref is left", async () => {
  const w = await world();
  const theirs = await person(w, { "fix.txt": "fixed\n" });
  const steps: Step[] = [];
  const r = await takeHead(w.input({ onStep: (s) => void steps.push(s) }));
  assert.deepEqual(r, { kind: "taken", sha: theirs });
  assert.deepEqual(steps, ["look", "fetched", "guarded", "relook", "ref-moved"]);
  assert.equal(await tip(w.git.engineGit, REF), theirs, "the guardrail checks and the next verify see the person's commits");
  assert.equal(await tip(w.git.engineGit, `refs/kiln-foreign/${BRANCH}`), null);
});

test("criterion 3: a head that touches CI paths is refused, shown, and engine.git keeps the engine's head", async () => {
  const w = await world();
  await person(w, { ".github": { "workflows": { "ci.yml": "on: push\n" } } } as never);
  const r = await takeHead(w.input());
  assert.equal(r.kind, "refused");
  assert.match((r as { message: string }).message, /not taken/);
  assert.equal(await tip(w.git.engineGit, REF), w.engineHead);
});

test("criterion 3: a head with a secret is refused without printing it", async () => {
  const w = await world();
  await person(w, { "cfg.txt": `key=${aws}\n` });
  const r = await takeHead(w.input());
  assert.equal(r.kind, "refused");
  assert.equal(JSON.stringify(r).includes(aws), false);
  assert.equal(await tip(w.git.engineGit, REF), w.engineHead);
});

test("criterion 3: a head that moved between the look and the act is refused and shown, whichever step it moves at", async () => {
  for (const at of ["fetched", "guarded"] as const) {
    const w = await world();
    const first = await person(w, { "one.txt": "1\n" });
    let second = "";
    const r = await takeHead(w.input({ onStep: async (s) => { if (s === at) second = await person(w, { "one.txt": "1\n", "two.txt": "2\n" }, first); } }));
    assert.equal(r.kind, "refused", at);
    assert.match((r as { message: string }).message, new RegExp(`${first.slice(0, 12)}`), `shows the head that was looked at (${at})`);
    if (at === "guarded") assert.match((r as { message: string }).message, new RegExp(second.slice(0, 12)), "and the one it moved to");
    assert.equal(await tip(w.git.engineGit, REF), w.engineHead, `nothing moved (${at})`);
  }
});

test("criterion 3: --head names what the person saw; another head is refused before anything is fetched", async () => {
  const w = await world();
  const theirs = await person(w, { "fix.txt": "fixed\n" });
  const steps: Step[] = [];
  const r = await takeHead(w.input({ expect: w.engineHead, onStep: (s) => void steps.push(s) }));
  assert.equal((r as { code: string }).code, "named-other");
  assert.match((r as { message: string }).message, new RegExp(theirs.slice(0, 12)));
  assert.deepEqual(steps, ["look"]);
  const ok = await takeHead(w.input({ expect: theirs }));
  assert.deepEqual(ok, { kind: "taken", sha: theirs });
});

test("the task branch of engine.git moved while the head was taken in: refused, nothing overwritten", async () => {
  const w = await world();
  await person(w, { "fix.txt": "fixed\n" });
  const other = await commitFiles(w.git.engineGit, { "z.txt": "z\n" }, { parent: w.base, message: "other" });
  const r = await takeHead(w.input({ onStep: async (s) => { if (s === "relook") await runGit(["update-ref", REF, other, w.engineHead], { gitDir: w.git.engineGit }); } }));
  assert.equal(r.kind, "refused");
  assert.equal(await tip(w.git.engineGit, REF), other);
});

test("a branch a person deleted is taken as nothing, and nothing is fetched", async () => {
  const w = await world();
  await runGit(["update-ref", "-d", REF], { gitDir: w.remote });
  const steps: Step[] = [];
  assert.deepEqual(await takeHead(w.input({ onStep: (s) => void steps.push(s) })), { kind: "taken", sha: null });
  assert.deepEqual(steps, ["look"]);
});
