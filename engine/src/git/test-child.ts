// Child process used by the lock and publish tests. Not a test file.
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { withLock } from "./lock.ts";
import { createProjectRepos, fetchBase, publish } from "./project.ts";

const [mode, ...rest] = process.argv.slice(2);

if (mode === "hold") {
  const [lockPath, log, holdMs, tag] = rest as [string, string, string, string];
  await withLock(lockPath, async () => {
    appendFileSync(log, `${tag} enter ${Date.now()}\n`);
    await sleep(Number(holdMs));
    appendFileSync(log, `${tag} exit ${Date.now()}\n`);
  });
} else if (mode === "hold-forever") {
  const [lockPath, readyFile] = rest as [string, string];
  await withLock(lockPath, async () => {
    appendFileSync(readyFile, "ready\n");
    await sleep(60_000);
  });
} else if (mode === "publish") {
  const [projectDir, remote] = rest as [string, string];
  const project = await createProjectRepos(projectDir);
  await fetchBase(project, { url: remote, base: "main" });
  await publish(project, { base: "main" });
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
