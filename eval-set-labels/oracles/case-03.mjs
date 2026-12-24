import { main, load } from "./lib.mjs";
main(async (dir) => {
  const { itemHtml } = await load(dir, "public/render.js");
  const title = `<img src=x onerror=alert(1)> & "q" 'a'`;
  const html = itemHtml({ id: 1, title, done: false, completed: false });
  const shown = html.slice(html.indexOf('<span class="title">') + 20, html.indexOf("</span>"));
  // Everything that matters is escaped: no raw <, >, ", ' and no & that is not the start of an entity.
  const ok = !/[<>"']/.test(shown) && !/&(?!(amp|lt|gt|quot|#39|#x27|apos);)/.test(shown) && shown.includes("&lt;img") && shown.includes("&quot;q&quot;") && /&(#39|#x27|apos);a&(#39|#x27|apos);/.test(shown) && shown.includes("&amp;");
  return [!ok, ok ? "title escaped" : `title reaches the page as ${shown}`];
});
