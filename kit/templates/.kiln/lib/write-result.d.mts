export type ResultIo = {
  writeFileSync(path: string, data: string): void;
  renameSync(from: string, to: string): void;
  readFileSync(path: string, encoding: "utf8"): string;
};
/** Throws unless verify.json read back byte for byte as written. */
export function writeVerified(dir: string, result: unknown, io?: ResultIo): void;
