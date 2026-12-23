/**
 * The bytes that the guardrail mounts put on the command line of `docker create` (L124). Each guarded file is one `--mount` argument
 * that holds its path twice (`target=/checkout/<path>` and `volume-subpath=<path>`), and the names are the head's, up to 4096 bytes each,
 * so a count alone does not bound the argument list: 2048 paths of 1000 bytes already fail with `spawn E2BIG`, a plain Error that the
 * engine would read as infrastructure and retry for free. The export refuses a head over `MAX_GUARD_MOUNT_BYTES`, as policy, before any
 * container exists.
 *
 * The limit: 768 KiB, three quarters of 1 MiB, which is the ARG_MAX of macOS (`getconf ARG_MAX` is 1048576 there; Linux gives 2 MiB with the
 * default stack, so macOS is the smallest limit that this engine runs on). The strings, their pointers and the environment of the docker
 * client share that 1 MiB. The other quarter (256 KiB) holds the rest of the `docker create` line (about 1 KiB) and the environment
 * (explicit and small, `runDocker`), with a wide margin for a larger environment.
 *
 * Other argument lists built from head content: none. The install, rebuild and verify commands, the writable and dependency paths, the
 * rebuild allowlist and the labels come from the project configuration at base or from the caller, each validated on its own
 * (`input.ts`, `rebuildArgv`); a path of the head reaches a command line only through these mounts.
 */
export const MAX_GUARD_MOUNT_BYTES = 768 * 1024;

/** The longest volume name that the engine can make: `kiln.<project 41>.<slot 41>.v-<id 41>.grader` is exactly this many bytes (pinned by a test that builds the name with `nameFor` from the longest ids the validators accept). */
export const MAX_VOLUME_NAME_BYTES = 139;

/**
 * What one guarded file adds to the argument list: two pointers (`--mount` and its value), `--mount\0`, and the value
 * `type=volume,source=<volume>,target=/checkout/<path>,volume-subpath=<path>,readonly\0`, at the longest volume name.
 */
export function guardMountArgBytes(path: string): number {
  const bytes = Buffer.byteLength(path);
  return 2 * 8 + "--mount".length + 1 + "type=volume,source=".length + MAX_VOLUME_NAME_BYTES + ",target=/checkout/".length + bytes + ",volume-subpath=".length + bytes + ",readonly".length + 1;
}

export function guardMountsBytes(paths: readonly string[]): number {
  return paths.reduce((sum, p) => sum + guardMountArgBytes(p), 0);
}
