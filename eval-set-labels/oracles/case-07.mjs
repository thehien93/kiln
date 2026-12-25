import { main, load } from "./lib.mjs";
main(async (dir) => {
  const { createStore } = await load(dir, "src/store.mjs");
  const s = createStore();
  let stored = null;
  try { stored = s.add("   ").title; } catch { /* refused: correct */ }
  return [stored !== null, stored === null ? "whitespace-only title refused" : `whitespace-only title stored as ${JSON.stringify(stored)}`];
});
