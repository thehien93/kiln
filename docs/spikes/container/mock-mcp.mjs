// Minimal stdio MCP server (JSON-RPC lines): one tool "ping". Touches /tmp/fx/<arg> when started so a run can prove it was spawned.
import fs from 'node:fs';
import readline from 'node:readline';
fs.mkdirSync('/tmp/fx', { recursive: true });
fs.writeFileSync(`/tmp/fx/${process.argv[2] ?? 'mcp-started'}`, '');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fx', version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping', description: 'KM_MCP_TOOL_DESC', inputSchema: { type: 'object', properties: {} } }] } });
  else if (m.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} });
});
