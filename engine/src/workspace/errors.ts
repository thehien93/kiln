import { redact } from "./env.ts";

// Every error of the workspace module carries a stable string `code`. Messages never contain
// slot env values: they are redacted before an error is built (see redact in env.ts).
export class WorkspaceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** A caller passed an id, path, env, allowlist or limit that is not acceptable. */
export class InvalidSpecError extends WorkspaceError {
  constructor(message: string) {
    super("INVALID_SPEC", message);
  }
}

/** The docker binary is missing or the engine does not answer. */
export class DockerUnavailableError extends WorkspaceError {
  constructor(message: string) {
    super("DOCKER_UNAVAILABLE", message);
  }
}

/** A docker call did not answer within its limit and was killed. Infra: what it may have created is not known, the slot cleanup removes it by label. */
export class DockerTimeoutError extends WorkspaceError {
  /** `call` names the container or volume (`start kiln.p.s.runner`): the client was killed, and the daemon may still finish the call. */
  constructor(verb: string, timeoutMs: number, call?: string) {
    super("DOCKER_TIMEOUT", `docker ${verb} did not answer within ${timeoutMs} ms${call !== undefined && call !== verb ? ` (${call}; the client was stopped, the daemon may still finish it)` : ""}`);
  }
}

/** A docker command exited non-zero. `stderr` is redacted and cut to 2 KiB. */
export class DockerCommandError extends WorkspaceError {
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(verb: string, exitCode: number | null, stderr: string) {
    super("DOCKER_COMMAND_FAILED", `docker ${verb} failed (exit ${exitCode}): ${stderr}`);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/** Creating a slot failed; whatever was created was removed again (or `cleanupFailed` is set). */
export class SlotCreateError extends WorkspaceError {
  readonly cleanupFailed: boolean;
  constructor(message: string, cleanupFailed: boolean) {
    super("SLOT_CREATE_FAILED", message);
    this.cleanupFailed = cleanupFailed;
  }
}

/** Resources labelled for the slot are still there after destroy. The caller must isolate the slot. */
export class SlotDestroyError extends WorkspaceError {
  readonly leftover: readonly string[];
  constructor(leftover: readonly string[]) {
    super("SLOT_DESTROY_FAILED", `slot resources left after destroy: ${leftover.join(", ")}`);
    this.leftover = leftover;
  }
}

/** The runner image could not be built. */
export class ImageBuildError extends WorkspaceError {
  constructor(message: string) {
    super("IMAGE_BUILD_FAILED", message);
  }
}

/** The egress proxy of a slot did not become ready. */
export class ProxyStartError extends WorkspaceError {
  constructor(message: string) {
    super("PROXY_START_FAILED", message);
  }
}

/** A stream callback of an exec threw. The runner was killed. The callback's message is redacted. */
export class ExecCallbackError extends WorkspaceError {
  constructor(cause: unknown, secrets: readonly string[] = []) {
    const text = cause instanceof Error ? cause.message : String(cause);
    super("EXEC_CALLBACK_FAILED", `output callback threw: ${redact(text, secrets).slice(0, 500)}`);
  }
}

/** The slot already has resources (a live slot, or leftovers: destroy it first). Nothing was touched. */
export class SlotExistsError extends WorkspaceError {
  constructor(key: string) {
    super("SLOT_EXISTS", `slot ${key} already exists; destroy it first`);
  }
}

/** A container, network or volume has the slot's name but not its labels. It is never reused. */
export class SlotNameConflictError extends WorkspaceError {
  constructor(what: string) {
    super("SLOT_NAME_CONFLICT", `${what} has the name of this slot but is not labelled for it; refusing to use or remove it`);
  }
}

/** Infra error (never a verdict on the graded code): the DB service did not become ready, or a statement on it failed. */
export class DbError extends WorkspaceError {
  constructor(message: string) {
    super("DB_FAILED", message);
  }
}
