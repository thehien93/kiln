import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  API_ANSWER_SCHEMA, EFFORT, ANTHROPIC_ENDPOINT, ANTHROPIC_VERSION, MAX_OUTPUT_TOKENS, ModelCallError, createAnthropicReadiness, readCapped, readinessFromConfig, upperBoundUsd,
} from "./anthropic.ts";
import { MAX_PROMPT_TICKET_CHARS, READINESS_SYSTEM, buildReadinessPrompt } from "./llm.ts";
import { DEFAULT_LIMITS } from "../contract/limits.ts";
import { parseTicket } from "./parse.ts";
import { ticketOf } from "./test-fixtures.ts";
import { bytes } from "./text.ts";

const KEY = "canary-key-0123456789abcdef";
const REQ = { system: "sys", prompt: "ticket" };
type Seen = { method: string | undefined; url: string | undefined; headers: IncomingMessage["headers"]; body: string };
const OK = { type: "message", stop_reason: "end_turn", content: [{ type: "text", text: '{"verdict":"ready","questions":[]}' }], usage: { input_tokens: 10, output_tokens: 5 } };

async function withServer<T>(handler: (req: IncomingMessage, res: ServerResponse, seen: Seen[]) => void, run: (fetchImpl: typeof fetch, seen: Seen[], urls: string[]) => Promise<T>): Promise<T> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      handler(req, res, seen);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const urls: string[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    urls.push(url);
    return fetch(url.replace("https://api.anthropic.com", base), init);
  }) as typeof fetch;
  try {
    return await run(fetchImpl, seen, urls);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const grantFor = (req = REQ) => ({ runId: 1, reservedUsd: upperBoundUsd(req) });
const model = (fetchImpl: typeof fetch, extra: object = {}) => createAnthropicReadiness({ apiKey: KEY, model: "claude-opus-5-5", fetchImpl, ...extra });

test("one request: fixed https URL, the headers, a body with no tools and one user turn, no redirect followed", async () => {
  let redirect: string | undefined;
  await withServer((_q, res) => json(res, 200, OK), async (f, seen, urls) => {
    let signal: unknown;
    const spy = ((u: string, init?: RequestInit) => { redirect = init?.redirect; signal = init?.signal; return f(u, init); }) as typeof fetch;
    const a = await model(spy).call(REQ, grantFor());
    assert.deepEqual(a, { text: '{"verdict":"ready","questions":[]}', usage: { inputTokens: 10, outputTokens: 5 } });
    assert.deepEqual(urls, [ANTHROPIC_ENDPOINT]);
    assert.equal(redirect, "error");
    assert.ok(signal instanceof AbortSignal, "the time limit is passed to fetch");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, "POST");
    assert.equal(seen[0]!.url, "/v1/messages");
    assert.equal(seen[0]!.headers["x-api-key"], KEY);
    assert.equal(seen[0]!.headers["anthropic-version"], ANTHROPIC_VERSION);
    assert.equal(seen[0]!.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(seen[0]!.body), { model: "claude-opus-5-5", max_tokens: MAX_OUTPUT_TOKENS, system: "sys", messages: [{ role: "user", content: "ticket" }], output_config: { effort: "low", format: { type: "json_schema", schema: API_ANSWER_SCHEMA } } });
    assert.equal(EFFORT, "low");
    assert.equal("thinking" in JSON.parse(seen[0]!.body), false, "thinking is never switched off: several models refuse it");
    assert.ok(MAX_OUTPUT_TOKENS >= 16_000, "room for thinking");
  });
});

test("a thinking block before the text does not matter: the block is chosen by its type", async () => {
  const body = { ...OK, content: [{ type: "thinking", thinking: "hm" }, OK.content[0]] };
  await withServer((_q, res) => json(res, 200, body), async (f) => {
    assert.equal((await model(f).call(REQ, grantFor())).text, OK.content[0]!.text);
  });
});

for (const status of [400, 401, 429, 500, 529]) {
  test(`HTTP ${status} is a call failure with the status, and no key or body in the message`, async () => {
    await withServer((_q, res) => json(res, status, { error: { message: `leaked ${KEY}` } }), async (f, seen) => {
      const e = await model(f).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
      assert.ok(e instanceof ModelCallError);
      assert.equal(e.kind, "http");
      assert.equal(e.status, status);
      assert.ok(!JSON.stringify([e.message, e.name, e.stack]).includes(KEY));
      assert.equal(seen.length, 1, "no retry inside");
    });
  });
}

test("a redirect is not followed", async () => {
  await withServer((_q, res, seen) => {
    if (seen.length === 1) { res.writeHead(307, { location: "http://127.0.0.1:1/steal" }); res.end(); } else json(res, 200, OK);
  }, async (f, seen) => {
    const e = await model(f).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
    assert.ok(e instanceof ModelCallError);
    assert.equal(seen.length, 1);
  });
});

test("a server that never answers ends at the time limit", async () => {
  await withServer(() => undefined, async (f) => {
    const e = await model(f, { timeoutMs: 100 }).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
    assert.ok(e instanceof ModelCallError && e.kind === "timeout", String(e));
  });
});

test("a body that stalls after the headers ends at the same limit", async () => {
  await withServer((_q, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); }, async (f) => {
    const e = await model(f, { timeoutMs: 150 }).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
    assert.ok(e instanceof ModelCallError && e.kind === "timeout", String(e));
  });
});

test("an oversized answer is refused, sent in one piece or in small ones", async () => {
  for (const pieces of [1, 50]) {
    await withServer((_q, res) => {
      const text = JSON.stringify({ ...OK, content: [{ type: "text", text: "x".repeat(5_000) }] });
      res.writeHead(200, { "content-type": "application/json" });
      const n = Math.ceil(text.length / pieces);
      for (let i = 0; i < text.length; i += n) res.write(text.slice(i, i + n));
      res.end();
    }, async (f) => {
      const e = await model(f, { maxResponseBytes: 1_000 }).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
      assert.ok(e instanceof ModelCallError && e.kind === "too-large", `${pieces}: ${String(e)}`);
    });
  }
});

test("readCapped keeps exactly the first N bytes however the chunks arrive", async () => {
  const data = Buffer.from("0123456789abcdefghij");
  const stream = (size: number) => new ReadableStream<Uint8Array>({
    start(c) { for (let i = 0; i < data.length; i += size) c.enqueue(data.subarray(i, i + size)); c.close(); },
  });
  for (const size of [1, 3, 7, 20]) {
    const r = await readCapped(stream(size), 10);
    assert.equal(Buffer.from(r.bytes).toString(), "0123456789", `chunk ${size}`);
    assert.equal(r.over, true);
  }
  assert.equal((await readCapped(stream(4), 20)).over, false);
});

for (const [name, body, kind] of [
  ["max_tokens", { ...OK, stop_reason: "max_tokens" }, "truncated"],
  ["refusal", { ...OK, stop_reason: "refusal" }, "refused"],
  ["no text block", { ...OK, content: [{ type: "thinking", thinking: "x" }] }, "bad-answer"],
  ["two text blocks", { ...OK, content: [OK.content[0], OK.content[0]] }, "bad-answer"],
  ["not an object", [1], "bad-answer"],
] as const) {
  test(`an answer that is not a normal end with one text block is a failure: ${name}`, async () => {
    await withServer((_q, res) => json(res, 200, body), async (f) => {
      const e = await model(f).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
      assert.ok(e instanceof ModelCallError);
      assert.equal(e.kind, kind, "the kinds are told apart for the report");
    });
  });
}

for (const reason of ["pause_turn", "tool_use", "max_tokens", "weird_new_reason", "stop_sequence_x"]) {
  test(`stop_reason ${reason} with one valid text block is refused`, async () => {
    await withServer((_q, res) => json(res, 200, { ...OK, stop_reason: reason }), async (f) => {
      const e = await model(f).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x);
      assert.ok(e instanceof ModelCallError, `${reason} gave an answer`);
    });
  });
}

test("the two stop reasons of a finished answer are accepted", async () => {
  for (const reason of ["end_turn", "stop_sequence"]) {
    await withServer((_q, res) => json(res, 200, { ...OK, stop_reason: reason }), async (f) => {
      assert.equal((await model(f).call(REQ, grantFor())).text, OK.content[0]!.text);
    });
  }
});

test("an abort from outside (the lock was lost) stops the request", async () => {
  await withServer(() => undefined, async (f) => {
    const ctl = new AbortController();
    const p = model(f).call(REQ, grantFor(), ctl.signal).then(() => undefined, (x: unknown) => x);
    setTimeout(() => ctl.abort(), 50);
    const give = Symbol("still running");
    const e = await Promise.race([p, new Promise((r) => setTimeout(() => r(give), 2000))]);
    assert.notEqual(e, give, "the abort from outside did not stop the request within 2 s");
    assert.ok(e instanceof ModelCallError && e.kind === "network", String(e));
  });
});

test("a model that does not support the effort setting is a config error at construction", () => {
  for (const m of ["claude-haiku-4-5-20251001", "claude-sonnet-4-5", "claude-opus-4-1", "claude-3-5-sonnet-20241022", "claude-sonnet-4-0"]) {
    assert.throws(() => readinessFromConfig({ runtime: "claude", model: m }, { ANTHROPIC_API_KEY: KEY }), /effort/, m);
  }
  for (const m of ["claude-opus-4-5-20251101", "claude-opus-4-6", "claude-sonnet-4-6", "claude-opus-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2", "claude-mythos-5"]) {
    assert.doesNotThrow(() => readinessFromConfig({ runtime: "claude", model: m }, { ANTHROPIC_API_KEY: KEY }), m);
  }
});

test("an answer without usable usage still gives its text and no usage (the cost is then unknown)", async () => {
  await withServer((_q, res) => json(res, 200, { ...OK, usage: { input_tokens: -1, output_tokens: "x" } }), async (f) => {
    assert.ok(await model(f).call(REQ, grantFor()).then(() => undefined, (x: unknown) => x) instanceof ModelCallError);
  });
  await withServer((_q, res) => { const { usage: _u, ...rest } = OK; json(res, 200, rest); }, async (f) => {
    assert.deepEqual(await model(f).call(REQ, grantFor()), { text: OK.content[0]!.text });
  });
});

test("without a reservation that covers the upper limit nothing is sent", async () => {
  await withServer((_q, res) => json(res, 200, OK), async (f, seen) => {
    const m = model(f);
    for (const g of [{ runId: 1, reservedUsd: upperBoundUsd(REQ) / 2 }, { runId: 1.5, reservedUsd: 100 }, undefined as never]) {
      const e = await m.call(REQ, g).then(() => undefined, (x: unknown) => x);
      assert.ok(e instanceof ModelCallError && e.kind === "no-grant");
    }
    assert.equal(seen.length, 0, "exact log: no request reached the server");
  });
});

test("the upper limit is derived from the real prompt builder at its largest, in bytes, and a default budget can afford it", () => {
  const body = `${"\u{1F600}".repeat(MAX_PROMPT_TICKET_CHARS)}\n\n## Acceptance criteria\n- ${"\u{1F600}".repeat(200)}`;
  const parsed = parseTicket(ticketOf({ title: "\u{1F600}".repeat(50), body }));
  const req = { system: READINESS_SYSTEM, prompt: buildReadinessPrompt(parsed) };
  const worstBytes = bytes(req.system) + bytes(req.prompt);
  assert.ok(worstBytes > 20_000, "the fixture really is large");
  // Independent arithmetic: 15 and 75 USD per million tokens, one token per byte at most, plus 256 framing tokens and the output cap.
  const expected = ((worstBytes + 256) * 15 + MAX_OUTPUT_TOKENS * 75) / 1_000_000;
  assert.ok(Math.abs(upperBoundUsd(req) - expected) < 1e-9);
  assert.ok(upperBoundUsd(req) < DEFAULT_LIMITS.run_budget_usd);
});

test("config errors are raised at construction, with the key in none of them", () => {
  const env = { ANTHROPIC_API_KEY: KEY };
  const bad = (f: () => unknown): string => {
    try { f(); } catch (e) { assert.equal((e as { code?: string }).code, "READINESS_UNAVAILABLE"); return (e as Error).message; }
    return assert.fail("did not throw");
  };
  const msgs = [
    bad(() => readinessFromConfig(undefined, env)),
    bad(() => readinessFromConfig({ runtime: "codex", model: "gpt-5" }, env)),
    bad(() => readinessFromConfig({ runtime: "claude", model: "opus" }, env)),
    bad(() => readinessFromConfig({ runtime: "claude", model: "claude-opus-5-5" }, {})),
    bad(() => readinessFromConfig({ runtime: "claude", model: "claude-opus-5-5" }, { ANTHROPIC_API_KEY: "a b c d e f g h" })),
  ];
  for (const m of msgs) assert.ok(!m.includes(KEY));
  assert.doesNotThrow(() => readinessFromConfig({ runtime: "claude", model: "claude-opus-5-5" }, env));
});
