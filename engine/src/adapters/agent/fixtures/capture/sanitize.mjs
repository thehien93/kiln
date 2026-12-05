// Trim a raw capture into a committed fixture: node sanitize.mjs <raw.jsonl> <out.jsonl>
// Keeps the field structure. Removes session/thread ids (every UUID becomes a numbered placeholder), machine paths,
// ports and timestamps, and shortens the long lists in Claude's system/init event.
import { readFileSync, writeFileSync } from "node:fs";

const [raw, out] = process.argv.slice(2);
if (raw === undefined || out === undefined) throw new Error("usage: sanitize.mjs <raw.jsonl> <out.jsonl>");

const ids = new Map();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const placeholder = (id) => {
  if (!ids.has(id)) ids.set(id, `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`);
  return ids.get(id);
};

const lines = readFileSync(raw, "utf8").split("\n").filter((l) => l.trim() !== "");
const cleaned = lines.map((line) => {
  const ev = JSON.parse(line);
  if (ev.type === "system" && ev.subtype === "init") {
    for (const [k, v] of Object.entries(ev)) if (Array.isArray(v)) ev[k] = v.slice(0, 2);
  }
  let text = JSON.stringify(ev);
  text = text.replace(/\/private\/tmp\/claude-501\/[^"\\]*?\/scratchpad\/[^/"\\]+/g, "");
  text = text.replace(/-private-tmp-claude-501-[^"\\/]*/g, "-work");
  text = text.replace(/\/Users\/[^/"\\]+/g, "/home/user");
  text = text.replace(UUID, placeholder);
  text = text.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT");
  text = text.replace(/"written_at":"[^"]*"/g, '"written_at":"2026-01-01T00:00:00.000Z"');
  text = text.replace(/"messaging_socket_path":"[^"]*"/g, '"messaging_socket_path":"/tmp/kiln.sock"');
  if (/hientn|\/Users\/|private\/tmp/.test(text)) throw new Error(`a machine path is left in: ${text.slice(0, 200)}`);
  return text;
});
writeFileSync(out, cleaned.join("\n") + "\n");
