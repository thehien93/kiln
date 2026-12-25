const MAX_TITLE = 100;

export class ValidationError extends Error {}

export function createStore() {
  const tasks = new Map();
  let nextId = 1;
  return {
    list() {
      return [...tasks.values()].map((t) => ({ ...t }));
    },
    get(id) {
      const t = tasks.get(id);
      return t === undefined ? undefined : { ...t };
    },
    add(title) {
      if (typeof title !== "string" || title.length === 0) throw new ValidationError("title is required");
      if (title.length > MAX_TITLE) throw new ValidationError("title is too long");
      const task = { id: nextId++, title, done: false };
      tasks.set(task.id, task);
      return { ...task };
    },
    markDone(id) {
      const t = tasks.get(id);
      if (t === undefined) return undefined;
      t.done = true;
      return { ...t };
    },
    remove(id) {
      return tasks.delete(id);
    },
  };
}
