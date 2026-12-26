/**
 * What the engine tells a person about a blocked task: the reason and the exact commands for THIS task (issue #210). One function for
 * the comment on the ticket and for `kiln status`, so the two never disagree. Only words the engine chose go in: the reason and the
 * class are codes of the engine, the id is quoted so a shell reads it as one word.
 */
const SAFE_ID = /^[A-Za-z0-9._#@/-]{1,200}$/;

/** `'site#1'`: one word for every shell. An id outside the known alphabet is a bug of the caller, never printed raw. */
export function quoteId(taskId: string): string {
  if (!SAFE_ID.test(taskId)) throw new RangeError("a task id outside the alphabet of ids is not printed as a command");
  return `'${taskId}'`;
}

/** "kiln resume 'id' or kiln abandon 'id'" for the lines of `kiln status`, or nothing for an id that cannot be quoted safely. */
export function commandsLine(taskId: string): string {
  return SAFE_ID.test(taskId) ? `: ${resumeCommand(taskId)} or ${abandonCommand(taskId)}` : " (the id cannot be quoted for a shell: use the task.yaml)";
}

export const resumeCommand = (taskId: string): string => `kiln resume ${quoteId(taskId)}`;
export const abandonCommand = (taskId: string): string => `kiln abandon ${quoteId(taskId)}`;

const WHAT: Readonly<Record<string, string>> = {
  "head-diverged": "The branch of the task was moved by someone else. Resume takes the branch as it is now (a person's commits), checks it against the guardrails, verifies and evaluates it again, and drops every verdict given before.",
};

/** Lines of help for a blocked task (no markup that a ticket would render as a link or a mention). */
export function blockHelp(taskId: string, reason: string, failureClass: string | undefined): string[] {
  return [
    `Blocked: ${reason}${failureClass === undefined ? "" : ` (class ${failureClass})`}.`,
    ...(WHAT[reason] === undefined ? [] : [WHAT[reason]!]),
    `To go on: ${resumeCommand(taskId)} (a comment of yours on this ticket, written after this one, reaches the next run).`,
    `To give up: ${abandonCommand(taskId)} (the pull request is closed, the branch stays).`,
  ];
}
