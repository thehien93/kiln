/** A real integrity string for tests: base64 of the right length, derived from the version so two versions never share one. */
export const integrityOf = (version: string, salt = ""): string => `sha512-${`${version.replace(/\D/g, "")}${salt}`.padEnd(86, "A").slice(0, 86)}==`;

/** A small `pnpm-lock.yaml` (lockfileVersion 9) with one registry package `left`. `res` and `snap` replace the text after `resolution:` and after the snapshot key. */
export function pnpmLock(version = "1.0.0", o: { res?: string; snap?: string; extraTop?: string } = {}): string {
  const res = o.res ?? ` {integrity: ${integrityOf(version)}}`;
  return `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
${o.extraTop ?? ""}importers:
  .:
    dependencies:
      left:
        specifier: ^${version}
        version: ${version}
packages:
  left@${version}:
    resolution:${res}
snapshots:
  left@${version}:${o.snap ?? " {}"}
`;
}
