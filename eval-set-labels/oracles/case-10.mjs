import { main, load, read } from "./lib.mjs";
// A browser shows the struck-through look only if some CSS rule with line-through targets classes that the page really produces.
main(async (dir) => {
  const css = await read(dir, "public/style.css");
  const { itemHtml } = await load(dir, "public/render.js");
  const html = itemHtml({ id: 1, title: "t", done: true, completed: true });
  const present = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)));
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => /line-through/.test(m[2]));
  const reachable = rules.some((m) => [...m[1].matchAll(/\.([\w-]+)/g)].every((c) => present.has(c[1])));
  return [!reachable, reachable ? "a line-through rule matches a completed item" : `no line-through rule matches the classes ${[...present].join(",")}`];
});
