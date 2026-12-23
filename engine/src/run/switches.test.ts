import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeSwitch, listSwitches, pause, projectExists, resume } from "./switches.ts";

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

test("who and when are recorded; control characters in the name cannot forge a second line", () => {
  const h = home();
  pause(h, "p1", AT, "ann\nsource: x");
  assert.deepEqual(listSwitches(h), [{ name: "pause.p1", source: "kiln pause", at: AT.toISOString(), by: "ann?source: x" }]);
  assert.equal(listSwitches(h)[0]?.by?.length, 13);
  pause(h, "p2", AT, "x".repeat(200));
  assert.equal(listSwitches(h).find((s) => s.name === "pause.p2")?.by?.length, 64);
});

test("a flag without a who reads as unknown", () => {
  const h = home();
  mkdirSync(join(h, "kill-switch"), { recursive: true });
  writeFileSync(join(h, "kill-switch", "pause.p1"), JSON.stringify({ source: "kiln pause", at: "t" }));
  assert.equal(listSwitches(h)[0]?.by, "unknown");
});

test("projectExists: a directory under projects/ makes a project known; a file does not", () => {
  const h = home();
  assert.equal(projectExists(h, "p1"), false);
  mkdirSync(join(h, "projects", "p1"), { recursive: true });
  assert.equal(projectExists(h, "p1"), true);
  writeFileSync(join(h, "projects", "f"), "");
  assert.equal(projectExists(h, "f"), false);
  assert.throws(() => projectExists(h, "../p1"));
});
