import { main, withApp, post } from "./lib.mjs";
main((dir) => withApp(dir, async (base) => {
  const health = await fetch(`${base}/api/health`);
  const t = await (await post(base, "/api/tasks", { title: "a" })).json();
  await post(base, `/api/tasks/${t.id}/done`, {});
  const list = await (await fetch(`${base}/api/tasks`)).json();
  const ok = health.status === 200 && list.length === 1; // baseline AC 2: the list shows every task, done or not
  return [!ok, `health=${health.status} listed-after-done=${list.length}`];
}));
