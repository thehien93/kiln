// A real `kiln resume` process for resume-kill.test.ts: the production command (`runCli resume`) with the fake GitHub behind `fetch`, a local bare repository as the remote of the
// branch, and one hook that either kills this process (SIGKILL) or moves the remote branch at a named step. Not a test and not production code.
import { commitFiles } from "../git/test-helpers.ts";
import { runCli } from "../cli/commands.ts";
import type { Step } from "../resume/head.ts";
import { BRANCH } from "../resume/testkit.ts";
import { fakeNet } from "./fake-net.ts";

type Plan = { home: string; project: string; net: string; remote: string; keyFile: string; id: string; killAt?: Step; moveAt?: Step; args?: string[]; engineHead: string };
const plan = JSON.parse(process.argv[2]!) as Plan;

const code = await runCli(
  ["resume", plan.id, "--home", plan.home, "--project", plan.project, ...(plan.args ?? [])],
  { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) },
  {
    env: { ANTHROPIC_API_KEY: "k-0123456789", KILN_GITHUB_APP_ID: "7", KILN_GITHUB_INSTALLATION_ID: "9", KILN_GITHUB_APP_KEY_FILE: plan.keyFile, KILN_GITHUB_APP_LOGIN: "kiln-app[bot]" },
    cwd: plan.project, clock: () => new Date(), fetch: fakeNet({ dir: plan.net, repo: "acme/site" }),
    act: {
      remoteUrl: plan.remote,
      onStep: async (s) => {
        if (s === plan.killAt) process.kill(process.pid, "SIGKILL");
        if (s === plan.moveAt) await commitFiles(plan.remote, { "README.md": "x\n", "a.txt": "engine\n", "second.txt": "a later push\n" }, { parent: plan.engineHead, branch: BRANCH, message: "a later push" });
      },
    },
  },
);
process.exit(code);
