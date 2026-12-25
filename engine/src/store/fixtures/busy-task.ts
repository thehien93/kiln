import { DatabaseSync } from "node:sqlite";

/** Test only: puts an existing task into a status in which a worker holds a slot, as a running engine of another process would leave it. */
export function markRunning(dbPath: string, taskId: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE tasks SET status = 'RUNNING', stage = 'implement' WHERE id = ?").run(taskId);
  } finally {
    db.close();
  }
}
