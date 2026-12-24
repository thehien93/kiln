import { main, load } from "./lib.mjs";
main(async (dir) => {
  const { itemHtml } = await load(dir, "public/render.js");
  const html = itemHtml({ id: 1, title: `<img src=x onerror=alert(1)> & "q"`, done: false, completed: false });
  const ok = !html.includes("<img") && html.includes("&lt;img");
  return [!ok, ok ? "title escaped" : "title reaches the page as markup"];
});
