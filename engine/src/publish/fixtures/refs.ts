import { fileURLToPath } from "node:url";
import type { ScannerRef } from "../scan-pool.ts";

const MODULE = fileURLToPath(new URL("./scanners.ts", import.meta.url));

export const MARK = "KILNFAKESECRET_Q7Z1X9";

export function scanner(exportName: string, allow?: unknown): ScannerRef {
  return { modulePath: MODULE, exportName, ...(allow !== undefined ? { allow } : {}) };
}

export const MARKER = scanner("markerScan");
export const CLEAN = scanner("cleanScan");
