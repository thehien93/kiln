import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { VerifyInputError } from "./errors.ts";
import { KERNEL_KILL_ATTEMPTS } from "./docker-run.ts";
import type { MainResult, RunCtx } from "./docker-run.ts";
import { describe as describeStage } from "./report.ts";
import { PACKAGE_MANAGERS, guardMounts, interpretPrepare, prepareWritable, rebuildArgv, rebuildCommand } from "./steps.ts";

describe("rebuildArgv: the allowlist becomes arguments, so each entry must be a plain package name", () => {
  test("package names, scoped or not, are passed through after `rebuild`", () => {
    assert.deepEqual(rebuildArgv("pnpm", ["esbuild", "@prisma/engines", "sharp.js"]), ["pnpm", "rebuild", "esbuild", "@prisma/engines", "sharp.js"]);
    assert.deepEqual(rebuildArgv("npm", []), ["npm", "rebuild"]);
  });
  const bad = ["--config.x=y", "-r", "a b", "../x", "a/b", "@scope", "@/x", "UPPER", "", "a;b", "$(x)", "a\nb", "x".repeat(215), ".hidden", "a\\b"];
  for (const name of bad) test(`refuses ${JSON.stringify(name.slice(0, 20))}`, () => assert.throws(() => rebuildArgv("pnpm", [name]), VerifyInputError));
  test("only the package managers that have a rebuild command are accepted", () => {
    assert.deepEqual([...PACKAGE_MANAGERS], ["pnpm", "npm"]);
    for (const m of ["yarn", "sh", "pnpm ", "", "/usr/bin/pnpm"]) assert.throws(() => rebuildArgv(m, ["a"]), VerifyInputError, m);
  });
});

test("guardMounts: one read-only mount per guardrail file, from the grader volume, over the same path in the checkout", () => {
  const m = guardMounts({ checkout: "c", evidence: "e", grader: "g", writable: [], guarded: ["scripts/verify", ".kiln/lib/a.mjs"] });
  assert.deepEqual(m, [
    { type: "volume", source: "g", target: "/checkout/scripts/verify", subpath: "scripts/verify", readonly: true },
    { type: "volume", source: "g", target: "/checkout/.kiln/lib/a.mjs", subpath: ".kiln/lib/a.mjs", readonly: true },
  ]);
});

// L90: the install-changed test no longer reaches these branches, so they are tested where they are decided.
describe("interpretPrepare: what the helper's end means for a tree that the head made", () => {
  const r = (over: Partial<MainResult>): MainResult => ({ exitCode: 0, timedOut: false, oomKilled: false, logTail: "tail", ...over });
  test("exit 0 is ready", () => assert.equal(interpretPrepare(r({}), "a writable path"), undefined));
  test("exit 3 (a tree that cannot be emptied), a timeout and an out-of-memory kill are each a fail of the head, with their own reason", () => {
    assert.match(interpretPrepare(r({ exitCode: 3, logTail: "cannot empty: EACCES\n" }), "a writable path")!, /holds a tree that cannot be emptied: cannot empty: EACCES/);
    assert.match(interpretPrepare(r({ exitCode: null, timedOut: true }), "a dependency path")!, /within the time limit/);
    assert.match(interpretPrepare(r({ exitCode: 137, oomKilled: true }), "a dependency path")!, /within the memory limit/);
  });
  test("exit 4 (a host I/O error), a crash and a kill from outside are infrastructure: thrown, never a verdict", () => {
    assert.throws(() => interpretPrepare(r({ exitCode: 4, logTail: "EIO" }), "a writable path"), /host I\/O error/);
    assert.throws(() => interpretPrepare(r({ exitCode: 1 }), "a writable path"), /failed \(exit 1\)/);
    assert.throws(() => interpretPrepare(r({ exitCode: 137 }), "a writable path"), /failed \(exit 137\)/);
  });
});

describe("a frozen install that fails because of the pnpmfile checksum says so (advice only; the verdict is the exit code)", () => {
  const fail = (logTail: string): MainResult => ({ exitCode: 1, timedOut: false, oomKilled: false, logTail });
  test("ERR_PNPM_LOCKFILE_CONFIG_MISMATCH at install adds the reason; other logs and other stages do not", () => {
    const d = describeStage("install", fail("ERR_PNPM_LOCKFILE_CONFIG_MISMATCH  Cannot proceed with the frozen installation. The current \"pnpmfileChecksum\" differs"));
    assert.equal(d.outcome, "failed");
    assert.match(d.reason, /install exited 1; the lockfile was made with a pnpmfile but the engine installs without one/);
    assert.equal(describeStage("install", fail("ERR_PNPM_OUTDATED_LOCKFILE")).reason, "install exited 1");
    assert.equal(describeStage("rebuild", fail("pnpmfileChecksum")).reason, "rebuild exited 1");
    assert.equal(describeStage("install", { exitCode: 0, timedOut: false, oomKilled: false, logTail: "pnpmfileChecksum" }).outcome, "passed");
  });
});

describe("prepareWritable with a fake docker: a helper killed by the kernel (the CI case) is tried again, then it is the head's fault", () => {
  let dir: string;
  const FAKE = `#!/bin/sh
D="$(dirname "$0")"
case "$1" in
  create) echo "id-1" ;;
  start) k=$(( $(cat "$D/n" 2>/dev/null || echo 0) + 1 )); echo $k > "$D/n" ;;
  wait) k=$(cat "$D/n"); cat "$D/code$k" 2>/dev/null || cat "$D/code" ;;
  inspect) cat "$D/oom" ;;
  events) cat "$D/events" 2>/dev/null ;;
  logs) echo tail ;;
esac
exit 0
`;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "kiln-fakeprep-"));
    writeFileSync(join(dir, "docker"), FAKE);
    chmodSync(join(dir, "docker"), 0o755);
  });
  const set = (files: Record<string, string>): void => {
    for (const f of ["code", "code1", "code2", "oom", "n", "events"]) rmSync(join(dir, f), { force: true });
    for (const [k, v] of Object.entries({ oom: "false", ...files })) writeFileSync(join(dir, k), v);
  };
  const run = async (): Promise<string | undefined> => {
    const bin = join(dir, "docker");
    const ctx: RunCtx = { id: "fake-prep-0001", slot: { key: "p-s", labels: {}, runner: { bin } } as unknown as RunCtx["slot"], bin, image: "img", made: { containers: [], volumes: [] } };
    return await prepareWritable(ctx, { checkout: "c", evidence: "e", grader: "g", writable: ["out"], guarded: [] });
  };
  const starts = (): number => Number(readFileSync(join(dir, "n"), "utf8"));
  test("exit 137, OOMKilled false, no kill event: KERNEL_KILL_ATTEMPTS tries, then a reason (the head), not an exception", async () => {
    set({ code: "137" });
    assert.match((await run())!, /memory limit/);
    assert.equal(starts(), KERNEL_KILL_ATTEMPTS);
  });
  test("a kill that does not come back is forgiven; OOMKilled true is the head's at once; a kill event is infrastructure", async () => {
    set({ code: "0", code1: "137" });
    assert.equal(await run(), undefined);
    assert.equal(starts(), 2);
    set({ code: "137", oom: "true" });
    assert.match((await run())!, /memory limit/);
    assert.equal(starts(), 1);
    set({ code: "137", events: "kill\n" });
    await assert.rejects(run(), /killed from outside/);
  });
});

describe("rebuildCommand: npm goes through the guard, pnpm does not (the guard is what refuses an alias under a listed name)", () => {
  test("npm is wrapped with the checkout path, and the argument list after it is untouched", () => {
    assert.deepEqual(rebuildCommand(["npm", "rebuild", "a", "@s/b"]), ["node", "/opt/kiln/kiln-rebuild-guard.mjs", "/checkout", "npm", "rebuild", "a", "@s/b"]);
  });
  test("pnpm runs as it is", () => assert.deepEqual(rebuildCommand(["pnpm", "rebuild", "a"]), ["pnpm", "rebuild", "a"]));
});
