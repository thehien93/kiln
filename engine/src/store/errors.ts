export type StoreErrorCode =
  | "SCHEMA_TOO_NEW"
  | "MIGRATION_FAILED"
  | "TASK_NOT_FOUND"
  | "TASK_EXISTS"
  | "STALE_TRANSITION"
  | "RUN_NOT_FOUND"
  | "MAX_RUNS_EXCEEDED"
  | "HANDOFF_EXISTS"
  | "PUSH_PENDING"
  | "NO_PENDING_PUSH"
  | "LOCK_HELD"
  | "LOCK_LOST"
  | "LEASE_HELD"
  | "LEASE_LOST"
  | "NOT_BEFORE"
  | "CLAIM_REFUSED"
  | "BUSY"
  | "INVALID_ARGUMENT"
  | "SQLITE";

export class StoreError extends Error {
  readonly code: StoreErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: StoreErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StoreError";
    this.code = code;
    this.details = details;
  }
}

/** Map an unexpected node:sqlite failure to a StoreError; StoreErrors pass through. */
export function wrapSqliteError(err: unknown): StoreError {
  if (err instanceof StoreError) return err;
  const e = err as { message?: unknown; errcode?: unknown };
  const message = typeof e?.message === "string" ? e.message : String(err);
  // SQLITE_BUSY (5) and SQLITE_LOCKED (6), including extended codes.
  const primary = typeof e?.errcode === "number" ? e.errcode & 0xff : undefined;
  if (primary === 5 || primary === 6) {
    return new StoreError("BUSY", `database is busy: ${message}`, {}, { cause: err });
  }
  return new StoreError("SQLITE", message, {}, { cause: err });
}
