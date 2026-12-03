export type GitErrorCode =
  | "INVALID_ARGUMENT"
  | "SPAWN_FAILED"
  | "GIT_FAILED"
  | "GIT_SIGNALED"
  | "TIMEOUT"
  | "OUTPUT_LIMIT"
  | "LOCK_TIMEOUT"
  | "REPO_UNSAFE"
  | "SHA_MISSING"
  | "GIT_UNSUPPORTED";

export interface GitErrorInit {
  exitCode?: number | null;
  stderr?: string;
}

/**
 * Every message, stderr and arg that reaches this class has already been
 * redacted by the caller (see run.ts). The class never takes a `cause`: Node's
 * spawn errors carry `spawnargs` and `env`.
 */
export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(code: GitErrorCode, message: string, init: GitErrorInit = {}) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.exitCode = init.exitCode ?? null;
    this.stderr = init.stderr ?? "";
  }
}
