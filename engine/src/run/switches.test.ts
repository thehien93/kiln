import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeSwitch, listSwitches, pause, resume } from "./switches.ts";

const AT = new Date("2026-12-06T00:00:00Z");
const home = (): string => mkdtempSync(join(tmpdir(), "kiln-sw-"));

test("pause sets a flag that stops the project; resume removes it", () => {
  const h = home();
  assert.equal(activeSwitch(h, "p1"), undefined);
  pause(h, undefined, AT);
  assert.equal(activeSwitch(h, "p1")?.name, "pause");
  assert.deepEqual(resume(h), ["pause"]);
  assert.equal(activeSwitch(h, "p1"), undefined);
});

test("a project pause does not stop another project", () => {
  const h = home();
  pause(h, "p1", AT);
  assert.ok(activeSwitch(h, "p1"));
  assert.equal(activeSwitch(h, "p2"), undefined);
  assert.deepEqual(resume(h, "p2"), []);
  assert.deepEqual(resume(h, "p1"), ["pause.p1"]);
});

test("resume leaves a switch that kiln pause did not write", () => {
  const h = home();
  pause(h, undefined, AT);
  mkdirSync(join(h, "kill-switch"), { recursive: true });
  writeFileSync(join(h, "kill-switch", "breaker"), JSON.stringify({ source: "circuit-breaker", at: "x" }));
  writeFileSync(join(h, "kill-switch", "garbled"), "not json");
  assert.deepEqual(resume(h), ["pause"]);
  assert.deepEqual(listSwitches(h).map((s) => s.name), ["breaker", "garbled"]);
  assert.equal(activeSwitch(h, "p1")?.source, "circuit-breaker");
});

test("a project id that is not a safe file name is refused", () => {
  assert.throws(() => pause(home(), "../x", AT));
});
