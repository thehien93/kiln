// Key-free mock that makes the model USE A TOOL once, so context that CLIs load lazily (nested CLAUDE.md, path rules,
// nested skills, subfolder AGENTS.md) shows up in the second request. Speaks the Anthropic Messages stream and the
// OpenAI Responses stream. Records every request to <out>. Usage: node mock-lazy.mjs <out> <target file> <workdir>
// No model is called: the "model" is this script. Written after the reviewer's mock for Claude (same idea).
import http from 'node:http';
import fs from 'node:fs';

const [out, target, workdir] = process.argv.slice(2);
let n = 0;
const sse = (t, d) => `event: ${t}\ndata: ${JSON.stringify(d)}\n\n`;

function anthropic(body, res) {
  const hasResult = body.includes('tool_result');
  const msg = { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  let s = sse('message_start', { type: 'message_start', message: msg });
  const block = hasResult ? { type: 'text', text: '' } : { type: 'tool_use', id: 'toolu_01', name: 'Read', input: {} };
  s += sse('content_block_start', { type: 'content_block_start', index: 0, content_block: block });
  s += sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: hasResult ? { type: 'text_delta', text: 'done' } : { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: target }) } });
  s += sse('content_block_stop', { type: 'content_block_stop', index: 0 });
  s += sse('message_delta', { type: 'message_delta', delta: { stop_reason: hasResult ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } });
  s += sse('message_stop', { type: 'message_stop' });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(s);
}

// Builds tool arguments from the tool's own schema, so it does not depend on the Codex version's tool name.
function codexCall(req) {
  const tools = (req.tools ?? []).filter((t) => t.type === 'function' || t.name);
  const pick = tools.find((t) => /^(shell|shell_command|exec_command)$/.test(t.name)) ?? tools.find((t) => /shell|exec/.test(t.name ?? ''));
  if (!pick) return null;
  const props = pick.parameters?.properties ?? {};
  const cmd = `cat ${target}`;
  const args = {};
  if ('cmd' in props) args.cmd = cmd;
  else if (props.command?.type === 'array') args.command = ['bash', '-lc', cmd];
  else args.command = cmd;
  if ('workdir' in props) args.workdir = workdir;
  return { name: pick.name, args, toolNames: tools.map((t) => t.name) };
}

function responses(body, res) {
  const parsed = JSON.parse(body);
  const hasOutput = body.includes('function_call_output');
  const call = hasOutput ? null : codexCall(parsed);
  const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
  let s = sse('response.created', { type: 'response.created', response: { id: `resp_${n}` } });
  const item = call
    ? { type: 'function_call', call_id: 'call_1', name: call.name, arguments: JSON.stringify(call.args) }
    : { type: 'message', role: 'assistant', id: `m_${n}`, content: [{ type: 'output_text', text: 'done' }] };
  s += sse('response.output_item.done', { type: 'response.output_item.done', item });
  s += sse('response.completed', { type: 'response.completed', response: { id: `resp_${n}`, output: [], usage } });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(s);
}

http.createServer((req, res) => {
  const ch = [];
  req.on('data', (c) => ch.push(c));
  req.on('end', () => {
    const body = Buffer.concat(ch).toString('utf8');
    fs.appendFileSync(out, JSON.stringify({ method: req.method, url: req.url, body }) + '\n');
    if (req.url.startsWith('/v1/messages')) { n++; return anthropic(body, res); }
    if (req.url.startsWith('/v1/responses')) { n++; return responses(body, res); }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
  });
}).listen(8080, '127.0.0.1');
