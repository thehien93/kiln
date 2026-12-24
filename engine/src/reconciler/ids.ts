/** The id of version `version` of the task `id` (`wedding-invite#142`, `wedding-invite#142@v2`). Same rule as `taskIdOf` of intake. */
export function intakeTaskId(id: string, version: number): string {
  const base = id.replace(/@v\d+$/, "");
  return version > 1 ? `${base}@v${version}` : base;
}
