import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeGithub } from "../../src/pr/test-fixtures.ts";
import { crashedAfterAccept } from "../../src/run/finalize-kit.ts";
import { REF, TASK_ID } from "../../src/run/test-kit.ts";
import { Store } from "../../src/store/index.ts";
import { seedNet, readNet, ticket } from "../../src/start/fake-net.ts";
import type { FakeIssue, FakePull, NetState } from "../../src/start/fake-net.ts";
import { PROJECT, rig } from "../../src/start/process-kit.ts";
import type { Rig } from "../../src/start/process-kit.ts";

export { TASK_ID };
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["--git-dir", dir, ...args], { encoding: "utf8" }).trim();

/** A home that holds a task the loop accepted (the real accept path of the loop's test kit), a project clone at its base, and a fake GitHub that has the branch and no PR: `kiln start` opens the draft PR. */
export async function accepted(yaml: string = PROJECT): Promise<Rig> {
  const e = await crashedAfterAccept(new FakeGithub());
  const text = yaml.replace("id: site", "id: proj");
  const base = await rig([], {}, text);
  e.store.close();
  e.close = () => undefined;
  mkdirSync(base.home, { recursive: true });
  cpSync(join(e.dir, "kiln.sqlite"), join(base.home, "kiln.sqlite"));
  // The loop's test kit has no scheduler: the claim a worker's claim writes is not in this database, and a task that was never claimed is not a state of the reconciler.
  const db = Store.open(join(base.home, "kiln.sqlite"), { clock: () => new Date() });
  try { if (!db.listEvents(TASK_ID).some((x) => x.type === "task.claimed")) db.appendEvent({ taskId: TASK_ID, type: "task.claimed", payload: { worker: "w", leaseUntil: "x" } }); } finally { db.close(); }
  cpSync(join(e.home, "projects"), join(base.home, "projects"), { recursive: true });
  cpSync(join(e.dir, "repos"), join(base.home, "projects", "proj", "repos"), { recursive: true });
  const engineGit = join(base.home, "projects", "proj", "repos", "engine.git");
  execFileSync("git", ["-C", base.project, "fetch", "-q", engineGit, "main:refs/remotes/e/main"]);
  execFileSync("git", ["-C", base.project, "reset", "-q", "--hard", "e/main"]);
  mkdirSync(join(base.project, ".kiln"), { recursive: true });
  writeFileSync(join(base.project, ".kiln", "project.yaml"), text);
  const tip = git(engineGit, "rev-parse", REF);
  seedNet(base.net, [ticket(1, "Task number 1", [])]);
  return { ...base, scenario: { ...base.scenario, branches: { [REF.replace("refs/heads/", "")]: tip } } };
}

/** What a person does on GitHub while the engine is not running: the fake GitHub's state is a file. */
export function asPerson(r: Rig, change: (s: NetState) => void): void {
  const s = readNet(r.net);
  change(s);
  const tmp = join(r.net, "net.json.person");
  writeFileSync(tmp, JSON.stringify(s)); // renamed over: the engine never reads half a file
  renameSync(tmp, join(r.net, "net.json"));
}
export const issueOf = (s: NetState, n = 1): FakeIssue => s.issues.find((i) => i.number === n)!;
export const pullOf = (s: NetState): FakePull => (s.pulls ?? [])[0]!;
