import { main, load } from "./lib.mjs";
main(async (dir) => {
  const { createStore } = await load(dir, "src/store.mjs");
  const s = createStore();
  const { id } = s.add("a");
  const first = s.markDone(id);
  const second = s.markDone(id);
  const ok = first.done === true && second.done === true && second.completedAt === first.completedAt && s.add("b").completedAt === null;
  return [!ok, `done after 1st=${first.done} after 2nd=${second.done}`];
});
