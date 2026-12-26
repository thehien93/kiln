import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { FakeGithub } from "../pr/test-fixtures.ts";
import { closeAll, crashedAfterAccept } from "../run/finalize-kit.ts";
import { REF, TASK_ID } from "../run/test-kit.ts";
import { TASK_COMPLETED } from "../run/state.ts";
import { readNet, seedNet, ticket } from "./fake-net.ts";
import { PROJECT, lines, reader, rig, start, stopAndExpect, wait } from "./process-kit.ts";
import type { Child, Rig } from "./process-kit.ts";

afterEach(closeAll);

// A task the loop accepted and nobody finished (the engine died before the PR): `kiln start`, the real process, finishes it.
// The state comes from the loop's own test kit (the real accept path); the process under test is the production entry over a fake GitHub.
const POINTS = ["before-pr-post", "after-pr-post", "before-link", "after-link"] as const;
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["--git-dir", dir, ...args], { encoding: "utf8" }).trim();

/** A home that holds the accepted task, a project clone whose base is the task's base, and a fake GitHub that has the branch and no PR. */
async function accepted(point?: (typeof POINTS)[number]): Promise<Rig> {
  const e = await crashedAfterAccept(new FakeGithub());
  const base = await rig([], point === undefined ? {} : { killOnce: point }, PROJECT.replace("id: site", "id: proj"));
  e.store.close();
  e.close = () => undefined; // closed here: the copy of the database below must not miss the log
  mkdirSync(base.home, { recursive: true });
  cpSync(join(e.dir, "kiln.sqlite"), join(base.home, "kiln.sqlite"));
  cpSync(join(e.home, "projects"), join(base.home, "projects"), { recursive: true });
  cpSync(join(e.dir, "repos"), join(base.home, "projects", "proj", "repos"), { recursive: true });
  const engineGit = join(base.home, "projects", "proj", "repos", "engine.git");
  execFileSync("git", ["-C", base.project, "fetch", "-q", engineGit, "main:refs/remotes/e/main"]);
  execFileSync("git", ["-C", base.project, "reset", "-q", "--hard", "e/main"]);
  mkdirSync(join(base.project, ".kiln"), { recursive: true });
  writeFileSync(join(base.project, ".kiln", "project.yaml"), PROJECT.replace("id: site", "id: proj"));
  const tip = git(engineGit, "rev-parse", REF);
  seedNet(base.net, [ticket(1, "Task number 1", [])]);
  return { ...base, scenario: { ...base.scenario, branches: { [REF.replace("refs/heads/", "")]: tip } } };
}

const completed = (r: Rig): boolean => {
  if (!existsSync(join(r.home, "kiln.sqlite"))) return false;
  const s = reader(r);
  try { return s.listEvents(TASK_ID).some((e) => e.type === TASK_COMPLETED); } finally { s.close(); }
};
const count = (r: Rig, type: string): number => {
  const s = reader(r);
  try { return s.listEvents(TASK_ID).filter((e) => e.type === type).length; } finally { s.close(); }
};

async function expectDone(r: Rig, c: Child): Promise<void> {
  await wait("the task is finished", () => completed(r), c, 40_000).catch((e: unknown) => {
    const st = reader(r);
    try { throw new Error(`${String(e)}; net: ${lines(r, "net.log").slice(-5).join(" | ")}; events: ${st.listEvents(TASK_ID).slice(-6).map((x) => `${x.type}:${JSON.stringify(x.payload).slice(0, 100)}`).join(" ; ")}`); } finally { st.close(); }
  });
  const pulls = readNet(r.net).pulls ?? [];
  assert.equal(pulls.length, 1, `one pull request: ${lines(r, "net.log").filter((l) => /pulls/.test(l)).join(" | ")}`);
  assert.equal(count(r, "pr.opened"), 1);
  assert.equal(count(r, "pr.linked"), 1);
  const links = readNet(r.net).issues[0]!.comments.filter((x) => x.body.includes("kiln:pr"));
  assert.equal(links.length, 1, "the ticket is told once");
  await wait("the ticket shows the review phase (#200)", () => readNet(r.net).issues[0]!.labels.includes("kiln:review"), c);
  assert.equal(readNet(r.net).issues[0]!.events.filter((e) => e.event === "labeled" && e.label === "kiln:review").length, 1, "the phase is written once");
  const s = reader(r);
  try { assert.equal(s.getTask(TASK_ID)?.status, "PR_OPEN"); } finally { s.close(); }
}

test("a task accepted and not finished: kiln start opens its draft PR once and tells the ticket once", async () => {
  const r = await accepted();
  const c = start(r);
  try {
    await expectDone(r, c);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

for (const point of POINTS) {
  test(`SIGKILL at ${point} of Finalize, then a new start: still one PR, one record, one comment, and the task is finished`, async () => {
    const r = await accepted(point);
    const first = start(r);
    try {
      const died = await Promise.race([first.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`the first process did not die at ${point}; err: ${first.err.join("").slice(-600)}`)), 40_000))]);
      assert.equal(died.signal, "SIGKILL");
      const before = (readNet(r.net).pulls ?? []).length;
      assert.equal(before, point === "before-pr-post" ? 0 : 1, "the PR exists exactly when the process died after the POST");
      const linked = readNet(r.net).issues[0]!.comments.filter((x) => x.body.includes("kiln:pr")).length;
      assert.equal(linked, point === "after-link" ? 1 : 0, "the ticket has its link exactly when the process died after the comment");
      const second = start(r);
      try {
        await expectDone(r, second);
        await stopAndExpect(second);
      } finally { second.proc.kill("SIGKILL"); }
    } finally { first.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}
