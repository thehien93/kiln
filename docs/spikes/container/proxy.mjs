// Spike egress proxy: HTTP CONNECT only, host:port allowlist from $ALLOW (comma separated "host:port").
// Resolves the name itself and refuses loopback/private/link-local targets, so an allowlisted name cannot be
// pointed at the host or at another slot. Logs one line per decision to stdout. No third-party packages.
import net from 'node:net';
import dns from 'node:dns/promises';

const allow = new Set((process.env.ALLOW ?? '').split(',').filter(Boolean));
const log = (decision, target, why = '') => console.log(`${decision} ${target} ${why}`.trim());

function isPrivate(ip) {
  if (net.isIPv6(ip)) return ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80') || ip.startsWith('::ffff:');
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

const server = net.createServer((client) => {
  client.once('data', async (head) => {
    const line = head.toString('latin1').split('\r\n', 1)[0];
    const m = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]$/.exec(line);
    if (!m) { log('DENY', JSON.stringify(line.slice(0, 80)), 'not CONNECT'); client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); return; }
    const target = `${m[1].toLowerCase()}:${m[2]}`;
    if (!allow.has(target)) { log('DENY', target, 'not in allowlist'); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    try {
      const addrs = await dns.lookup(m[1], { all: true });
      const ok = addrs.filter((a) => !isPrivate(a.address));
      if (ok.length === 0) { log('DENY', target, `resolves only to private ${addrs.map((a) => a.address)}`); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const up = net.connect({ host: ok[0].address, port: Number(m[2]) });
      up.once('connect', () => { log('ALLOW', target, ok[0].address); client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(client); client.pipe(up); });
      up.on('error', (e) => { log('ERROR', target, e.code); client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
      client.on('error', () => up.destroy());
      client.on('close', () => up.destroy());
    } catch (e) { log('ERROR', target, e.code ?? String(e)); client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); }
  });
  client.on('error', () => {});
});
server.listen(3128, '0.0.0.0', () => console.log(`listening, allow=${[...allow].join(' ')}`));
