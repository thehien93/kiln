import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export type McpTool = { name: string; inputSchema?: { properties?: Record<string, unknown> } };
export type McpReply = { id?: number | string; result?: Record<string, unknown>; error?: { code: number; message: string } };

/**
 * A minimal MCP client over stdio (one JSON message per line): enough to drive a real server through
 * `docker exec -i`. Test support only: the engine never talks MCP itself, the CLI does.
 */
export class McpClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, (r: McpReply) => void>();
  #id = 0;
  stderr = "";
  /** Every message of the server that is not an answer: notifications and requests of the server. Test support. */
  readonly fromServer: Array<{ method: string; id?: unknown }> = [];

  constructor(command: string, args: readonly string[]) {
    this.#child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" } });
    this.#child.stderr.on("data", (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-4000); });
    this.#child.stdin.on("error", () => {});
    createInterface({ input: this.#child.stdout }).on("line", (line) => {
      let m: McpReply;
      try { m = JSON.parse(line) as McpReply; } catch { return; }
      const o = m as { method?: unknown; id?: unknown };
      if (typeof o.method === "string") this.fromServer.push({ method: o.method, ...(o.id === undefined ? {} : { id: o.id }) });
      if (typeof m.id === "number" && o.method === undefined) { this.#pending.get(m.id)?.(m); this.#pending.delete(m.id); }
    });
  }

  request(method: string, params: unknown, timeoutMs = 90_000): Promise<McpReply> {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out; stderr: ${this.stderr}`)), timeoutMs);
      this.#pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async start(): Promise<void> {
    const r = await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "kiln-test", version: "0" } });
    if (r.error !== undefined) throw new Error(`initialize failed: ${r.error.message}`);
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  async tools(): Promise<McpTool[]> {
    return ((await this.request("tools/list", {})).result?.["tools"] ?? []) as McpTool[];
  }

  /** The text of a tool call, and whether the server or the guard reported an error. */
  async call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
    const r = await this.request("tools/call", { name, arguments: args });
    if (r.error !== undefined) return { text: r.error.message, isError: true };
    const content = (r.result?.["content"] ?? []) as { type: string; text?: string }[];
    return { text: content.map((c) => c.text ?? "").join("\n"), isError: r.result?.["isError"] === true };
  }

  close(): void {
    this.#child.stdin.end();
    this.#child.kill("SIGKILL");
  }
}
