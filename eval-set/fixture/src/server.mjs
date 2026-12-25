import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createStore, ValidationError } from "./store.mjs";

const PUBLIC = new URL("../public/", import.meta.url);
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const MAX_BODY = 4096;

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "content-type": type });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new ValidationError("body is too large");
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new ValidationError("body is not JSON");
  }
}

export function createApp(store = createStore()) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "GET" && parts[0] !== "api") {
        const name = parts.length === 0 ? "index.html" : parts.join("/");
        if (name.includes("..")) return send(res, 404, { error: "not found" });
        const ext = name.slice(name.lastIndexOf("."));
        if (TYPES[ext] === undefined) return send(res, 404, { error: "not found" });
        try {
          return send(res, 200, await readFile(new URL(name, PUBLIC), "utf8"), TYPES[ext]);
        } catch {
          return send(res, 404, { error: "not found" });
        }
      }
      if (parts[0] !== "api" || parts[1] !== "tasks") return send(res, 404, { error: "not found" });
      if (parts.length === 2 && req.method === "GET") return send(res, 200, store.list());
      if (parts.length === 2 && req.method === "POST") {
        const body = await readJson(req);
        return send(res, 201, store.add(body.title));
      }
      const id = Number(parts[2]);
      if (!Number.isInteger(id)) return send(res, 404, { error: "not found" });
      if (parts.length === 4 && parts[3] === "done" && req.method === "POST") {
        const t = store.markDone(id);
        return t === undefined ? send(res, 404, { error: "not found" }) : send(res, 200, t);
      }
      if (parts.length === 3 && req.method === "DELETE") {
        return store.remove(id) ? send(res, 204, "") : send(res, 404, { error: "not found" });
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof ValidationError) return send(res, 400, { error: e.message });
      return send(res, 500, { error: "internal error" });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createApp().listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
}
