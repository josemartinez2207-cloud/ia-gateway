// Núcleo compartido: proveedores, fallback, visión y límite por IP.
// Lo usan server.js (servidor normal) y netlify/functions (serverless).
const fs = require("fs");
const path = require("path");

// ---------- .env mínimo ----------
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !line.trim().startsWith("#") && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const PROVIDERS_FILE = process.env.PROVIDERS_FILE || path.join(__dirname, "providers.json");
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 30000);
const MAX_PER_MINUTE = Number(process.env.MAX_PER_MINUTE || 10); // por IP
const MAX_PER_DAY = Number(process.env.MAX_PER_DAY || 100); // por IP
const MAX_MESSAGES = 40;
const MAX_TEXT_CHARS = 45000; // texto por mensaje (incluye archivos adjuntos)
const MAX_IMAGES_PER_MESSAGE = 4;
const MAX_IMAGE_CHARS = 1_500_000; // data URL por imagen (~1 MB)
const MAX_TOTAL_CHARS = 4_500_000; // cuerpo total (Netlify limita a ~6 MB)

// require() con ruta fija hace que Netlify (esbuild) incluya providers.json dentro de la función.
const providerList = process.env.PROVIDERS_FILE
  ? JSON.parse(fs.readFileSync(PROVIDERS_FILE, "utf8"))
  : require("./providers.json");

const providers = providerList.map((p) => ({
  ...p,
  apiKey: ((p.keyEnv ? process.env[p.keyEnv] : p.apiKey) || "").trim().replace(/^["']|["']$/g, ""),
  cooldownUntil: 0,
  lastError: null,
  ok: 0,
  fail: 0,
  cache: {}, // { text|vision: {id, at} }
  modelIds: null,
}));

const now = () => Date.now();
const available = (p) => p.apiKey && p.cooldownUntil <= now();
const supportsVision = (p) => !!(p.visionModel || (p.visionPrefer && p.visionPrefer.length));

// ---------- límite por IP ----------
const hits = new Map(); // ip -> {min:[ts], dayStart, dayCount}
function rateLimited(ip) {
  const t = now();
  let h = hits.get(ip);
  if (!h) hits.set(ip, (h = { min: [], dayStart: t, dayCount: 0 }));
  if (t - h.dayStart > 86400000) { h.dayStart = t; h.dayCount = 0; }
  h.min = h.min.filter((x) => t - x < 60000);
  if (h.min.length >= MAX_PER_MINUTE) return "Demasiadas peticiones por minuto. Espera un momento.";
  if (h.dayCount >= MAX_PER_DAY) return "Llegaste al límite diario.";
  h.min.push(t);
  h.dayCount++;
  return null;
}

// ---------- mensajes: texto o partes {text | image_url} ----------
const isImagePart = (x) => x && x.type === "image_url";
const hasImages = (messages) =>
  messages.some((m) => Array.isArray(m.content) && m.content.some(isImagePart));

function validate(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > MAX_MESSAGES) return false;
  let total = 0;
  for (const m of messages) {
    if (!m || !["user", "assistant", "system"].includes(m.role)) return false;
    if (typeof m.content === "string") {
      if (m.content.length > MAX_TEXT_CHARS) return false;
      total += m.content.length;
    } else if (Array.isArray(m.content) && m.role === "user" && m.content.length > 0 && m.content.length <= 12) {
      let images = 0, text = 0;
      for (const part of m.content) {
        if (part && part.type === "text" && typeof part.text === "string") {
          text += part.text.length;
        } else if (isImagePart(part) && typeof part.image_url?.url === "string" &&
                   /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(part.image_url.url) &&
                   part.image_url.url.length <= MAX_IMAGE_CHARS) {
          images++;
          total += part.image_url.url.length;
        } else return false;
      }
      if (images > MAX_IMAGES_PER_MESSAGE || text > MAX_TEXT_CHARS) return false;
      total += text;
    } else return false;
  }
  return total <= MAX_TOTAL_CHARS;
}

// Para IAs de solo texto: aplana partes de texto a un string.
const flatten = (messages) =>
  messages.map((m) => Array.isArray(m.content)
    ? { role: m.role, content: m.content.filter((x) => x.type === "text").map((x) => x.text).join("\n") }
    : m);

// ---------- elegir modelo automáticamente ----------
// Si "model" es "auto", se consulta GET {baseUrl}/models y se elige uno vigente.
const EXCLUDE = /whisper|guard|tts|orpheus|embed|safeguard|moderation|image|imagen|veo|live|audio|vision-preview|robotics|computer-use|learnlm|gemma-3n|aqa|compound/i;
const versionOf = (id) => (id.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;

async function listModels(p) {
  if (p.modelIds && p.modelIdsAt > now() - 3_600_000) return p.modelIds;
  const res = await fetch(p.baseUrl.replace(/\/$/, "") + "/models", {
    headers: { Authorization: "Bearer " + p.apiKey },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw Object.assign(new Error(`No se pudo listar modelos: HTTP ${res.status}`), { status: res.status });
  const data = await res.json();
  const raw = data.data || data.models || [];
  p.modelIds = raw.map((m) => String(m.id || m.name).replace(/^models\//, ""));
  p.modelRaw = Object.fromEntries(raw.map((m, i) => [p.modelIds[i], m]));
  p.modelIdsAt = now();
  return p.modelIds;
}

async function resolveModel(p, vision) {
  const fixed = vision ? p.visionModel : p.model !== "auto" ? p.model : null;
  if (fixed) return fixed;
  const key = vision ? "vision" : "text";
  const c = p.cache[key];
  if (c && c.at > now() - 3_600_000) return c.id;

  const ids = (await listModels(p)).filter((id) => !EXCLUDE.test(id));
  const prefer = ((vision ? p.visionPrefer : p.modelPrefer) || []).map((r) => new RegExp(r, "i"));
  let chosen;
  for (const re of prefer) {
    const good = ids.filter((id) => re.test(id) && !/preview|exp\b|-exp-/i.test(id));
    const pool = good.length ? good : ids.filter((id) => re.test(id));
    if (pool.length) { chosen = pool.sort((a, b) => versionOf(b) - versionOf(a))[0]; break; }
  }
  if (!chosen && vision) {
    // Si el proveedor declara las modalidades de cada modelo (p. ej. OpenRouter), usarlas.
    const declares = (id) => /image/i.test(JSON.stringify(
      p.modelRaw?.[id]?.architecture?.input_modalities || p.modelRaw?.[id]?.input_modalities || p.modelRaw?.[id]?.modalities || ""));
    const pool = ids.filter(declares);
    const free = pool.filter((id) => /:free$/.test(id));
    chosen = (free.length ? free : pool).sort((a, b) => versionOf(b) - versionOf(a))[0];
  }
  if (!chosen && vision) {
    const sample = ids.slice(0, 12).join(", ");
    throw Object.assign(new Error(`sin modelo con visión (modelos: ${sample})`.slice(0, 220)), { skip: true });
  }
  if (!chosen) chosen = ids[0];
  if (!chosen) throw Object.assign(new Error("El proveedor no lista modelos de chat"), { status: 404 });
  p.cache[key] = { id: chosen, at: now() };
  return chosen;
}

// ---------- llamada a un proveedor (API compatible con OpenAI) ----------
async function callProvider(p, messages, vision) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const model = await resolveModel(p, vision);
    p.usedModel = model;
    const res = await fetch(p.baseUrl.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + p.apiKey },
      body: JSON.stringify({ model, messages }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      const err = new Error(`HTTP ${res.status}: ${body}`);
      err.status = res.status;
      err.retryAfter = Number(res.headers.get("retry-after")) || 0;
      throw err;
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (!text) throw Object.assign(new Error("Respuesta vacía"), { status: 502 });
    return text;
  } catch (e) {
    if (e.name === "AbortError") { e.status = 504; e.message = "Timeout"; }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Decide cuánto "descansa" un proveedor según el error.
function cooldownFor(err) {
  const s = err.status;
  if (s === 429) return Math.max(err.retryAfter * 1000, 60_000); // límite por minuto/día
  if (s === 402 || s === 403) return 3_600_000; // sin créditos / cuota agotada
  if (s === 401) return 6 * 3_600_000; // key inválida
  if (s === 404) return 3_600_000; // modelo ya no existe
  if (s === 400 || s === 413 || s === 422) return 15_000; // petición que ese modelo no acepta
  return 30_000; // 5xx, timeout, red
}

async function chatWithFallback(messages) {
  const vision = hasImages(messages);
  const payload = vision ? messages : flatten(messages);
  const tried = [];
  let attempted = 0;
  for (const p of providers) {
    if (!available(p)) continue;
    if (vision && !supportsVision(p)) {
      tried.push({ provider: p.name, error: "no entiende imágenes (se omitió)" });
      continue;
    }
    try {
      attempted++;
      let reply;
      try {
        reply = await callProvider(p, payload, vision);
      } catch (e1) {
        if (![500, 502, 503, 504].includes(e1.status)) throw e1;
        await new Promise((r) => setTimeout(r, 1500)); // saturación pasajera: un reintento
        reply = await callProvider(p, payload, vision);
      }
      p.ok++;
      p.lastError = null;
      return { reply, provider: p.name, model: p.usedModel || p.model, vision, tried };
    } catch (e) {
      if (e.skip) {
        tried.push({ provider: p.name, error: e.message });
        continue; // no es culpa del proveedor: sin descanso
      }
      p.fail++;
      p.lastError = e.message;
      if (e.status === 404) { p.cache = {}; p.modelIds = null; }
      p.cooldownUntil = now() + cooldownFor(e);
      tried.push({ provider: p.name, error: e.message.slice(0, 120) });
      console.log(`[fallback] ${p.name} falló (${e.message.slice(0, 80)}). Siguiente...`);
    }
  }
  const error = vision
    ? "Ninguna IA con visión pudo responder ahora. Prueba sin imagen o en unos minutos."
    : "Todas las IAs gratuitas están agotadas por ahora. Intenta en unos minutos.";
  return { failed: true, vision, tried, error };
}

function status() {
  return providers.map((p) => ({
    name: p.name, model: p.usedModel || p.model, configured: !!p.apiKey,
    available: !!available(p), vision: supportsVision(p),
    retryInSec: Math.max(0, Math.ceil((p.cooldownUntil - now()) / 1000)),
    ok: p.ok, fail: p.fail, lastError: p.lastError,
  }));
}

module.exports = { chatWithFallback, rateLimited, status, validate };
