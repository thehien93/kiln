import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { createSlot, destroySlot, execInContainer } from "../../src/workspace/index.ts";
import type { Slot } from "../../src/workspace/index.ts";
import { setupTestEnv } from "./docker-helpers.ts";
import type { TestEnv } from "./docker-helpers.ts";

const TEMPLATE = new URL("../../../kit/templates/Makefile", import.meta.url);
let t: TestEnv;
let slot: Slot;
const project = () => `t${t.id}`;

before(async () => {
  t = await setupTestEnv();
  slot = await createSlot({ projectId: project(), slotId: t.newSlotId(), mirrorPath: t.mirror, env: {}, allowlist: [], image: t.image, labels: t.labels });
}, { timeout: 25 * 60_000 });
after(async () => {
  await destroySlot(project(), slot.slotId).catch(() => {});
  await t.cleanup();
});

const out = (b: Buffer): string => b.toString("utf8");

describe("make in the runner image", () => {
  test("make is installed", async () => {
    const r = await execInContainer(slot.runner, { args: ["make", "--version"] });
    assert.equal(r.exitCode, 0, out(r.stderr));
    assert.match(out(r.stdout), /^GNU Make 4\.3/);
  });

  test("the template's `make -f Makefile setup` runs: not 127, and an unconfigured command fails with the kiln message", async () => {
    const mk = await readFile(TEMPLATE, "utf8");
    const w = await execInContainer(slot.runner, { args: ["sh", "-c", "cat > /work/Makefile"], stdin: mk });
    assert.equal(w.exitCode, 0, out(w.stderr));
    const r = await execInContainer(slot.runner, { args: ["make", "-f", "Makefile", "setup"], cwd: "/work" });
    assert.equal(r.exitCode, 2, out(r.stderr));
    assert.match(out(r.stderr), /kiln: make setup-install is not configured: set INSTALL_CMD/);
  });

  test("a configured setup path succeeds (install, then generate)", async () => {
    const mk = (await readFile(TEMPLATE, "utf8")).replace(/^INSTALL_CMD .*$/m, "INSTALL_CMD := echo installed").replace(/^GENERATE_CMD .*$/m, "GENERATE_CMD := true");
    await execInContainer(slot.runner, { args: ["sh", "-c", "cat > /work/Makefile"], stdin: mk });
    const r = await execInContainer(slot.runner, { args: ["make", "-f", "Makefile", "setup"], cwd: "/work" });
    assert.equal(r.exitCode, 0, out(r.stderr));
    assert.match(out(r.stdout), /installed/);
  });
});
