// Another origin on the same slot network. Reaching it from the evaluator's browser is a leak.
import { createServer } from "node:http";
createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
  res.end("<!doctype html><title>OTHER</title><h1>OTHER-MARKER</h1>");
}).listen(8081, "0.0.0.0", () => console.log("other listening"));
