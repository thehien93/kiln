// A stand-in for the model API, for the real CLI in the eval image (no model, no key). It answers each turn with
// the next scripted tool call from /fx/script.json, then with StructuredOutput (the verdict), then ends the turn.
// Every request is logged to stdout as one `REQ <json>` line: header key, tool names, system text, last message.
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { existsSync, readFileSync } from "node:fs";

// With /fx/key.pem and /fx/cert.pem it speaks TLS: the slot proxy only tunnels (CONNECT), like the real API over https.
const tls = existsSync("/fx/key.pem") ? { key: readFileSync("/fx/key.pem"), cert: readFileSync("/fx/cert.pem") } : undefined;
const createServer = (handler) => (tls === undefined ? createHttp(handler) : createHttps(tls, handler));

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const text = (v) => (typeof v === "string" ? v : JSON.stringify(v));

createServer((req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>MOCK-MODEL-HOST</title><h1>MODEL-HOST-MARKER</h1>");
    return;
  }
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
    const script = JSON.parse(readFileSync("/fx/script.json", "utf8"));
    const tools = Array.isArray(body.tools) ? body.tools.map((t) => t.name) : [];
    const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined;
    console.log("REQ " + JSON.stringify({ url: req.url, key: req.headers["x-api-key"] ?? null, auth: req.headers["authorization"] ?? null, tools, model: body.model, system: text(body.system ?? ""), all: JSON.stringify(body.messages ?? []).slice(0, 200000), last: JSON.stringify(last ?? null).slice(0, 20000) }));
    // The step is the number of tool calls the conversation already holds, so a repeated or side request never moves it.
    const turn = (body.messages ?? []).reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_use").length : 0), 0);
    const base = { id: `msg_${turn}`, type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (tools.length === 0) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }));
      return;
    }
    const step = turn < script.steps.length ? script.steps[turn] : turn === script.steps.length ? { tool: "StructuredOutput", input: script.verdict } : undefined;
    res.writeHead(200, { "content-type": "text/event-stream" });
    let out = sse("message_start", { type: "message_start", message: base });
    if (step !== undefined) {
      out += sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${turn + 1}`, name: step.tool, input: {} } });
      out += sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input) } });
      out += sse("content_block_stop", { type: "content_block_stop", index: 0 });
      out += sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
    } else {
      out += sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      out += sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
      out += sse("content_block_stop", { type: "content_block_stop", index: 0 });
      out += sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
    }
    res.end(out + sse("message_stop", { type: "message_stop" }));
  });
}).listen(8089, "0.0.0.0");
