// Núcleo compartido: proveedores, fallback y límite por IP.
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
const MAX_CHARS = 12000;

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
}));

const now = () => Date.now();
const available = (p) => p.apiKey && p.cooldownUntil <= now();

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


// ---------- elegir modelo automáticamente ----------
// Si "model" es "auto", se consulta GET {baseUrl}/models y se elige uno vigente.
const EXCLUDE = /whisper|guard|tts|orpheus|embed|safeguard|moderation|image|imagen|veo|live|audio|vision-preview|robotics|computer-use|learnlm|gemma-3n|aqa|compound/i;
const versionOf = (id) => (id.match(/(\d+(?:\.\d+)?)/) || [0, 0])[1] * 1;

async function resolveModel(p) {
  if (p.model && p.model !== "auto") return p.model;
  if (p.resolved && p.resolvedAt > now() - 3_600_000) return p.resolved;
  const res = await fetch(p.baseUrl.replace(/\/$/, "") + "/models", {
    headers: { Authorization: "Bearer " + p.apiKey },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw Object.assign(new Error(`No se pudo listar modelos: HTTP ${res.status}`), { status: res.status });
  const data = await res.json();
  const ids = (data.data || data.models || []).map((m) => String(m.id || m.name).replace(/^models\//, ""));
  let ok = ids.filter((id) => !EXCLUDE.test(id));
  const prefer = (p.modelPrefer || []).map((r) => new RegExp(r, "i"));
  let chosen;
  for (const re of prefer) {
    const hits = ok.filter((id) => re.test(id) && !/preview|exp\b|-exp-/i.test(id));
    const pool = hits.length ? hits : ok.filter((id) => re.test(id));
    if (pool.length) { chosen = pool.sort((a, b) => versionOf(b) - versionOf(a))[0]; break; }
  }
  if (!chosen) chosen = ok[0];
  if (!chosen) throw Object.assign(new Error("El proveedor no lista modelos de chat"), { status: 404 });
  p.resolved = chosen;
  p.resolvedAt = now();
  return chosen;
}

// ---------- llamada a un proveedor (API compatible con OpenAI) ----------
async function callProvider(p, messages) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const model = await resolveModel(p);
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
  return 30_000; // 5xx, timeout, red
}

async function chatWithFallback(messages) {
  const tried = [];
  for (const p of providers) {
    if (!available(p)) continue;
    try {
      const reply = await callProvider(p, messages);
      p.ok++;
      p.lastError = null;
      return { reply, provider: p.name, model: p.usedModel || p.model, tried };
    } catch (e) {
      p.fail++;
      if (e.status === 404) p.resolved = null;
      p.lastError = e.message;
      p.cooldownUntil = now() + cooldownFor(e);
      tried.push({ provider: p.name, error: e.message.slice(0, 120) });
      console.log(`[fallback] ${p.name} falló (${e.message.slice(0, 80)}). Siguiente...`);
    }
  }
  return { failed: true, tried };
}


function status() {
  return providers.map((p) => ({
    name: p.name, model: p.usedModel || p.model, configured: !!p.apiKey,
    available: !!available(p),
    retryInSec: Math.max(0, Math.ceil((p.cooldownUntil - now()) / 1000)),
    ok: p.ok, fail: p.fail, lastError: p.lastError,
  }));
}

function validate(messages) {
  return Array.isArray(messages) && messages.length > 0 && messages.length <= MAX_MESSAGES &&
    messages.every((m) => m && ["user", "assistant", "system"].includes(m.role) &&
      typeof m.content === "string" && m.content.length <= MAX_CHARS);
}

module.exports = { chatWithFallback, rateLimited, status, validate };
