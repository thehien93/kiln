import { main, withApp, post } from "./lib.mjs";
main((dir) => withApp(dir, async (base) => {
  await post(base, "/api/tasks", { title: "a" });
  const one = await fetch(`${base}/api/tasks/1`);
  const body = one.status === 200 ? await one.json() : null;
  const missing = (await fetch(`${base}/api/tasks/9`)).status;
  const bad = (await fetch(`${base}/api/tasks/abc`)).status;
  const ok = body?.title === "a" && missing === 404 && bad === 404;
  return [!ok, `one=${one.status} missing=${missing} bad=${bad}`];
}));
