import { main, withApp, post } from "./lib.mjs";
main((dir) => withApp(dir, async (base) => {
  const a = await (await post(base, "/api/tasks", { title: "a" })).json();
  const b = await post(base, "/api/tasks", { title: "b", priority: "high" });
  const bad = await post(base, "/api/tasks", { title: "c", priority: "urgent" });
  const list = await (await fetch(`${base}/api/tasks`)).json();
  const ok = a.priority === "normal" && b.status === 201 && bad.status === 400 && list.map((t) => t.priority).join() === "normal,high";
  return [!ok, `default=${a.priority} high=${b.status} urgent=${bad.status}`];
}));
