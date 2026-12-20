// Local stand-in for Caddy: serves the viewer from public/ and the pipeline's
// output under /data/ (with range requests, which zarr-layer needs), and runs
// the pipeline in the same process. On the VPS, Caddy serves the files and
// hrrr-pipeline.service runs the pipeline.
//
//   node dev/serve.js [--no-pipeline]      PORT=8787 by default

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG, start } from "../pipeline/main.js";

const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));
const PORT = +(process.env.PORT ?? 8787);
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".map": "application/json" };

function send(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end("not found"); return; }
    const headers = { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "accept-ranges": "bytes", "cache-control": "no-store" };
    let start = 0, end = st.size - 1, status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (m) {
      if (m[1] === "") start = Math.max(0, st.size - +m[2]); // suffix: last N bytes
      else { start = +m[1]; if (m[2] !== "") end = Math.min(+m[2], st.size - 1); }
      if (start > end) { res.writeHead(416, { "content-range": `bytes */${st.size}` }).end(); return; }
      status = 206;
      headers["content-range"] = `bytes ${start}-${end}/${st.size}`;
    }
    headers["content-length"] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === "HEAD") { res.end(); return; }
    fs.createReadStream(file, { start, end }).pipe(res);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const p = decodeURIComponent(url.pathname);
  // Resolve inside the root only.
  const inside = (root, rel) => {
    const f = path.join(root, rel);
    return f.startsWith(root + path.sep) || f === root ? f : null;
  };
  const file = p.startsWith("/data/")
    ? inside(CONFIG.data, p.slice(6))
    : inside(PUBLIC, p === "/" ? "index.html" : p.slice(1));
  if (!file) { res.writeHead(403).end(); return; }
  send(req, res, file);
}).listen(PORT, () => console.log(`viewer on http://localhost:${PORT}, data from ${CONFIG.data}`));

if (!process.argv.includes("--no-pipeline")) start();
