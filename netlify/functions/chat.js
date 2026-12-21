// Netlify Function: POST /api/chat
const { chatWithFallback, rateLimited, validate } = require("../../core");
const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json; charset=utf-8" } });

exports.default = async (req, context) => {
  if (req.method !== "POST") return json(405, { error: "Método no permitido" });
  const limit = rateLimited(context.ip || "desconocida");
  if (limit) return json(429, { error: limit });
  let messages;
  try { messages = (await req.json()).messages; } catch { return json(400, { error: "JSON inválido" }); }
  if (!validate(messages)) return json(400, { error: "Mensajes inválidos" });
  const out = await chatWithFallback(messages.filter((m) => m.role !== "system"));
  if (out.failed) return json(503, { error: "Todas las IAs gratuitas están agotadas por ahora. Intenta en unos minutos.", tried: out.tried });
  return json(200, out);
};
exports.config = { path: "/api/chat" };
