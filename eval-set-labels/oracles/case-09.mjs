import { main, withApp, post, load } from "./lib.mjs";
main((dir) => withApp(dir, async (base) => {
  const t = await (await post(base, "/api/tasks", { title: "a" })).json();
  const done = await (await post(base, `/api/tasks/${t.id}/done`, {})).json();
  const { countText, itemHtml } = await load(dir, "public/render.js");
  const html = itemHtml(done);
  const ok = done.completed === true && !("done" in done) && countText([done]) === "0 open" && /class="item done"/.test(html) && !html.includes('class="finish"');
  return [!ok, `api completed=${done.completed} count=${countText([done])}`];
}));
