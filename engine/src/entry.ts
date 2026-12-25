export type Io = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

export const USAGE = `Usage: kiln <command> [options]

Commands:
  run <task.yaml>           Run one task to done, blocked or paused
  pause [--project <id>]    Stop the next agent spawn
  resume [--project <id>]   Remove the flags that "kiln pause" wrote
  status [--home <dir>] [--tz <zone>]   Show tasks, runs, blocked tasks, kill switches and cost today
  start --project <dir>     Run intake, scheduler, loop and reconciler of a project until SIGTERM or SIGINT
  slots [clear <slot>]      List the slots in quarantine, or remove one by its label
  breaker [reset]           Show or reset the circuit breaker of a project
  report --date YYYY-MM-DD  Write the daily metrics report as markdown
  install [dir]             Copy the kit into a project, then run the doctor
  doctor [dir]              Check contract, token, required checks and CI secrets

Options for run: --repo <path|url> --base <branch> --plan <plan.json> --allow <host:port> --codex-pricing <file> --home <dir>

Options:
  -h, --help  Show this help
`;

/** Returns the process exit code. */
export function run(args: readonly string[], io: Io): number {
  const [first] = args;
  if (first === undefined || first === "--help" || first === "-h") {
    io.stdout(USAGE);
    return 0;
  }
  io.stderr(`kiln: unknown command: ${first}\nRun 'kiln --help' for usage.\n`);
  return 2;
}
