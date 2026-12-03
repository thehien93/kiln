export type Io = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

export const USAGE = `Usage: kiln <command> [options]

Commands:
  (none yet: run, pause and resume arrive with the run loop)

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
