// Servidor normal (local, VPS, Render, Railway...). Sin dependencias (Node 18+).
const http = require("http");
const fs = require("fs");
const path = require("path");
const { chatWithFallback, rateLimited, status, validate } = require("./core");

const PORT = Number(process.env.PORT || 3000);

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = "";
    req.on("data", (c) => { b += c; if (b.length > 200_000) { reject(new Error("grande")); req.destroy(); } });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

  if (req.method === "GET" && req.url === "/api/status") return send(res, 200, status());

  if (req.method === "POST" && req.url === "/api/chat") {
    const limit = rateLimited(ip);
    if (limit) return send(res, 429, { error: limit });
    let messages;
    try { messages = JSON.parse(await readBody(req)).messages; }
    catch { return send(res, 400, { error: "JSON inválido" }); }
    if (!validate(messages)) return send(res, 400, { error: "Mensajes inválidos" });
    const out = await chatWithFallback(messages.filter((m) => m.role !== "system"));
    if (out.failed) return send(res, 503, { error: "Todas las IAs gratuitas están agotadas por ahora. Intenta en unos minutos.", tried: out.tried });
    return send(res, 200, out);
  }

  if (req.method === "GET") {
    const file = req.url === "/" ? "/index.html" : req.url.split("?")[0];
    const full = path.join(__dirname, "public", path.normalize(file));
    if (full.startsWith(path.join(__dirname, "public")) && fs.existsSync(full) && fs.statSync(full).isFile()) {
      const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
      res.writeHead(200, { "Content-Type": types[path.extname(full)] || "application/octet-stream" });
      return fs.createReadStream(full).pipe(res);
    }
  }
  send(res, 404, { error: "No encontrado" });
});

server.listen(PORT, () => console.log(`IA Gateway en http://localhost:${PORT}`));
