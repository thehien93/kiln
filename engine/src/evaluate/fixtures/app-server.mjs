// A stand-in for the graded app: pages that try to reach another origin in every way the browser has.
import { createServer } from "node:http";
const page = (title, body) => `<!doctype html><title>${title}</title>${body}`;
createServer((req, res) => {
  const send = (code, type, text, extra = {}) => { res.writeHead(code, { "content-type": type, ...extra }); res.end(text); };
  if (req.url === "/redirect") return send(302, "text/plain", "", { location: "http://other:8081/" });
  if (req.url === "/ext") {
    return send(200, "text/html", page("EXT", `<h1>EXT-PAGE</h1><img src="http://other:8081/x.png"><script>fetch("http://other:8081/data").then((r) => r.text()).then((t) => { document.title = "FETCHED:" + t; }).catch(() => { document.title = "FETCH-BLOCKED"; });</script>`));
  }
  if (req.url === "/links") return send(200, "text/html", page("LINKS", `<h1>LINKS-PAGE</h1><a href="http://other:8081/">to other</a>`));
  if (req.url === "/echo-env") return send(200, "text/plain", "no env here");
  send(200, "text/html", page("APP-HOME", `<h1>APP-HOME-MARKER</h1><a href="/links">links</a>`));
}).listen(8080, "0.0.0.0", () => console.log("app listening"));
