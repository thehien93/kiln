// App-like fixture, run with `node -e <this file> <mode> ...` inside a container (the image has no driver).
// It speaks the postgres wire protocol with SCRAM-SHA-256 over TCP, like a real app would through DATABASE_URL.
//   serve                  HTTP on $PORT: /db, /put?v=X, /rows, /quit; uses $DATABASE_URL
//   query <url> <sql>      print JSON { rows } or { error }
const net = require("node:net"), http = require("node:http"), c = require("node:crypto");
const hmac = (k, d) => c.createHmac("sha256", k).update(d).digest();
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const msg = (t, body) => Buffer.concat([Buffer.from(t), i32(body.length + 4), body]);
const cstr = (s) => Buffer.from(s + "\0");

function query(url, sql) {
  const u = new URL(url), user = decodeURIComponent(u.username), pw = decodeURIComponent(u.password), db = u.pathname.slice(1);
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: u.hostname, port: Number(u.port || 5432) });
    let buf = Buffer.alloc(0), nonce = c.randomBytes(18).toString("base64"), firstBare, serverFirst, saltedKey, rows = [], err, queried = false;
    s.on("error", reject);
    s.on("close", () => reject(new Error("connection closed")));
    const params = Buffer.concat([cstr("user"), cstr(user), cstr("database"), cstr(db), Buffer.from([0])]);
    s.write(Buffer.concat([i32(params.length + 8), i32(196608), params]));
    const handle = (t, b) => {
      if (t === "R") {
        const code = b.readInt32BE(0);
        if (code === 10) {
          firstBare = `n=,r=${nonce}`;
          const first = Buffer.from("n,," + firstBare);
          s.write(msg("p", Buffer.concat([cstr("SCRAM-SHA-256"), i32(first.length), first])));
        } else if (code === 11) {
          serverFirst = b.subarray(4).toString();
          const p = Object.fromEntries(serverFirst.split(",").map((x) => [x[0], x.slice(2)]));
          saltedKey = c.pbkdf2Sync(pw, Buffer.from(p.s, "base64"), Number(p.i), 32, "sha256");
          const noProof = `c=biws,r=${p.r}`;
          const ck = hmac(saltedKey, "Client Key"), sig = hmac(c.createHash("sha256").update(ck).digest(), `${firstBare},${serverFirst},${noProof}`);
          const proof = Buffer.from(ck.map((x, i) => x ^ sig[i])).toString("base64");
          s.write(msg("p", Buffer.from(`${noProof},p=${proof}`)));
        }
      } else if (t === "D") {
        let o = 2; const row = [];
        for (let n = b.readInt16BE(0); n > 0; n--) { const l = b.readInt32BE(o); o += 4; row.push(l < 0 ? null : b.subarray(o, o + l).toString()); if (l > 0) o += l; }
        rows.push(row);
      } else if (t === "E") {
        err = b.toString().replace(/\0/g, " ").slice(0, 300);
      } else if (t === "Z" && !queried) {
        queried = true;
        s.write(msg("Q", cstr(sql)));
      } else if (t === "Z") {
        { s.removeAllListeners("close"); s.end(msg("X", Buffer.alloc(0))); err ? reject(new Error(err)) : resolve(rows); }
      }
    };
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const len = buf.readInt32BE(1);
        if (buf.length < len + 1) break;
        const t = String.fromCharCode(buf[0]), b = buf.subarray(5, len + 1);
        buf = buf.subarray(len + 1);
        handle(t, b);
        if (t === "E" && !queried) { s.removeAllListeners("close"); s.destroy(); reject(new Error(err)); return; }
      }
    });
  });
}

const [mode, ...args] = process.argv.slice(1);
if (mode === "query") {
  query(args[0], args[1]).then((rows) => console.log(JSON.stringify({ rows })), (e) => console.log(JSON.stringify({ error: e.message })));
} else if (mode === "serve") {
  const url = process.env.DATABASE_URL;
  const q = (sql) => query(url, sql);
  q("CREATE TABLE IF NOT EXISTS notes (v text)").then(() => {
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, "http://x");
      try {
        if (u.pathname === "/db") return res.end(JSON.stringify((await q("SELECT current_database()"))[0][0]));
        if (u.pathname === "/put") { await q(`INSERT INTO notes VALUES ('${u.searchParams.get("v").replace(/[^a-z0-9-]/g, "")}')`); return res.end("ok"); }
        if (u.pathname === "/rows") return res.end(JSON.stringify((await q("SELECT v FROM notes ORDER BY v")).map((r) => r[0])));
        if (u.pathname === "/quit") { res.end("bye"); return process.exit(0); }
        res.statusCode = 404; res.end();
      } catch (e) { res.statusCode = 500; res.end(String(e.message)); }
    });
    srv.listen(Number(process.env.PORT), "0.0.0.0");
    setTimeout(() => process.exit(0), 180_000).unref();
  }, (e) => { console.error("startup failed: " + e.message); process.exit(1); });
}
