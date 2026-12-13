const http = require("http");
const fs = require("fs");
const path = require("path");
const file = path.join(__dirname, "index.html");
const port = Number(process.env.PORT || 8080);
http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200, {"Content-Type":"text/plain"}); return res.end("ok"); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(500); return res.end("Application file unavailable"); }
    res.writeHead(200, {"Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store"});
    res.end(data);
  });
}).listen(port, "0.0.0.0");