import { main, withApp, post } from "./lib.mjs";
main((dir) => withApp(dir, async (base) => {
  await post(base, "/api/tasks", { title: "late", due: "2026-03-01" });
  await post(base, "/api/tasks", { title: "none" });
  await post(base, "/api/tasks", { title: "early", due: "2026-01-01" });
  const bad = await post(base, "/api/tasks", { title: "x", due: "2026-02-30" });
  const order = (await (await fetch(`${base}/api/tasks`)).json()).map((t) => t.title).join();
  const ok = order === "early,late,none" && bad.status === 400;
  return [!ok, `order=${order} invalid-date=${bad.status}`];
}));
