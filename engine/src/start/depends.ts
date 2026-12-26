import { readFileSync } from "node:fs";
import { loadTask } from "../contract/index.ts";
import type { Task } from "../store/index.ts";
import type { Reporter } from "./report.ts";
import { taskFileOf } from "./task-runner.ts";

/**
 * `depends_on` of a task, read (and checked) from its task file in the dossier: the scheduler holds a task back until
 * these are merged. A file that is missing or does not pass the contract is an error shown once, and the task WAITS: it
 * is given a dependency that nothing can satisfy, never an empty list (that would run it beside the work it needs).
 */
export function dependsOnFile(home: string, rep: Pick<Reporter, "error">): (t: Task) => readonly string[] {
  const shown = new Set<string>();
  return (t) => {
    try {
      return loadTask(readFileSync(taskFileOf(home, t.project, t.id), "utf8")).depends_on ?? [];
    } catch (e) {
      if (!shown.has(t.id)) { shown.add(t.id); rep.error("task.file-unreadable", e, t.id); }
      return [`${t.id}: task file unreadable`];
    }
  };
}
