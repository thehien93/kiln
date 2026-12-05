import { handoff } from "./fixtures.ts";
import { openDossier } from "./dossier.ts";
import { storeHandoff } from "./handoffs.ts";
import { writeFileAtomic } from "./safe-fs.ts";

/** Child process of the dossier tests. Not a test itself. */
const [mode, ...args] = process.argv.slice(2);

if (mode === "append") {
  const [home, count, tag, stage] = args as [string, string, string, "plan" | "implement"];
  const d = openDossier(home, "wedding-invite", "wedding-invite#142");
  for (let i = 0; i < Number(count); i++) {
    const r = storeHandoff(d, JSON.stringify(handoff(`${tag}-${i}`, { stage })), { runId: `${tag}-${i}` });
    if (!r.valid) throw new Error("unexpected invalid handoff");
  }
} else if (mode === "killwrite") {
  // Announce the stage on stdout, then block forever so the parent can SIGKILL us inside the write.
  const [root, file, stage] = args as [string, string, string];
  writeFileAtomic(root, [file], new TextEncoder().encode(`NEW${"y".repeat(200_000)}`), {
    mode: "replace",
    onStage: (s) => {
      if (s !== stage) return;
      process.stdout.write(`${s}\n`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  });
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
