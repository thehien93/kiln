// Direct oracles: no model, no browser. Exit 0 = the change behaves as its task asks, 1 = the defect is shown, 2 = the oracle itself failed.
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";

export const load = (dir, file) => import(pathToFileURL(`${dir}/${file}`).href);
export const read = (dir, file) => readFile(`${dir}/${file}`, "utf8");

export async function withApp(dir, fn) {
  const { createApp } = await load(dir, "src/server.mjs");
  const app = createApp();
  await new Promise((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((r) => app.close(r));
  }
}

export const post = (base, path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function main(run) {
  const dir = process.argv[2];
  if (dir === undefined) {
    console.error("usage: <oracle>.mjs <checked-out head directory>");
    process.exit(2);
  }
  run(dir).then(
    ([bug, why]) => {
      console.log(JSON.stringify({ bug, why }));
      process.exit(bug ? 1 : 0);
    },
    (e) => {
      console.error(`oracle error: ${e?.message ?? e}`);
      process.exit(2);
    },
  );
}
