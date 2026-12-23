/**
 * How a workspace error code is read by the caller: `policy` is a verdict on the graded code, `config` is a
 * caller or setup mistake, `infra` is the machine failing (never a verdict on the code). Classification is by
 * this list, never by message text. A test fails when a code in errors.ts is missing here.
 */
export type ErrorClass = "policy" | "config" | "infra";

export const WORKSPACE_ERROR_CLASSES: Readonly<Record<string, ErrorClass>> = {
  INVALID_SPEC: "config",
  SLOT_EXISTS: "config",
  SLOT_NAME_CONFLICT: "config",
  EXEC_CALLBACK_FAILED: "config",
  DOCKER_UNAVAILABLE: "infra",
  DOCKER_COMMAND_FAILED: "infra",
  SLOT_CREATE_FAILED: "infra",
  SLOT_DESTROY_FAILED: "infra",
  IMAGE_BUILD_FAILED: "infra",
  PROXY_START_FAILED: "infra",
  DB_FAILED: "infra",
  SLOT_POOL_FULL: "infra",
};

export function classifyWorkspaceError(code: string): ErrorClass {
  const c = WORKSPACE_ERROR_CLASSES[code];
  if (c === undefined) throw new Error(`workspace error code ${code} is not classified`);
  return c;
}
