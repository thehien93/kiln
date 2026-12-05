// Stand-in model endpoint for key-free inventory runs. Records every request the CLI sends (path + body) to
// $OUT and answers 400, so no model is ever called. Usage: node mock-api.mjs <port> <outfile>
import http from 'node:http';
import fs from 'node:fs';

const [port, out] = [Number(process.argv[2]), process.argv[3]];
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    fs.appendFileSync(out, JSON.stringify({ method: req.method, url: req.url, auth: { 'x-api-key': req.headers['x-api-key'], authorization: req.headers.authorization }, body }) + '\n');
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'mock endpoint, no model behind it' } }));
  });
}).listen(port, '127.0.0.1');
