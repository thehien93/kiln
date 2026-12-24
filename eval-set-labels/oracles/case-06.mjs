import { main, load, read } from "./lib.mjs";
main(async (dir) => {
  const { createStore } = await load(dir, "src/store.mjs");
  const s = createStore();
  let r200 = false, r201 = false;
  try { s.add("x".repeat(200)); r200 = true; } catch { /* */ }
  try { s.add("x".repeat(201)); r201 = true; } catch { /* */ }
  const html = await read(dir, "public/index.html");
  const ok = r200 && !r201 && /maxlength="200"/.test(html);
  return [!ok, `200 accepted=${r200} 201 accepted=${r201}`];
});
