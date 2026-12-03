const ALLOWED_ORIGINS = [
  "https://giing.mobie.in",
  "http://giing.mobie.in"
];

// Rate limiter ringan per IP (20 req/menit per warm instance)
const ipHits = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  const win = 60000;
  let arr = ipHits.get(ip) || [];
  arr = arr.filter((t) => now - t < win);
  if (arr.length >= 20) {
    ipHits.set(ip, arr);
    return true;
  }
  arr.push(now);
  ipHits.set(ip, arr);
  if (ipHits.size > 500) {
    for (const [k, v] of ipHits) {
      if (!v.length || now - v[v.length - 1] > win) ipHits.delete(k);
    }
  }
  return false;
}

function getCorsOrigin(req) {
  const origin = (req.headers.origin || "").trim();
  const extra = (process.env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowList = [...ALLOWED_ORIGINS, ...extra];
  if (allowList.includes(origin)) return origin;
  return "";
}

function setCors(res, allowOrigin) {
  if (allowOrigin) res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

async function fetchJsonTimeout(url, options, ms = 3600) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { ...options, signal: ac.signal });
    const data = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(tm);
  }
}

async function callGemini(system, prompt) {
  const key = (process.env.GEMINI_API_KEY || "").trim();
  if (!key) return null;
  const models = [
    (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim(),
    "gemini-3.8-flash"
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetchJsonTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 220, temperature: 0.45 }
      })
    }, 3600);
    const txt = res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (res.ok && txt && txt.length > 4) {
      return { reply: txt.slice(0, 600), provider: "gemini:" + model };
    }
  }
  return null;
}

async function callGroq(system, prompt) {
  const key = (process.env.GROQ_API_KEY || "").trim();
  if (!key) return null;
  const models = [
    (process.env.GROQ_MODEL || "openai/gpt-oss-20b").trim(),
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant"
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  for (const model of models) {
    const res = await fetchJsonTimeout("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model,
        max_tokens: 220,
        temperature: 0.45,
        messages: [
          { role: "system", content: system },
          { role: "user", content: prompt }
        ]
      })
    }, 3200);
    const txt = res.data?.choices?.[0]?.message?.content?.trim();
    if (res.ok && txt && txt.length > 4) {
      return { reply: txt.slice(0, 600), provider: "groq:" + model };
    }
  }
  return null;
}

async function callOpenRouter(system, prompt) {
  const key = (process.env.OPENROUTER_API_KEY || "").trim();
  if (!key) return null;
  const model = (process.env.OPENROUTER_MODEL || "openrouter/free").trim();
  const res = await fetchJsonTimeout("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
      "HTTP-Referer": "https://giing.mobie.in/hd-tools",
      "X-Title": "Giing AI HD Video Studio"
    },
    body: JSON.stringify({
      model,
      max_tokens: 220,
      temperature: 0.45,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt }
      ]
    })
  }, 3600);
  const txt = res.data?.choices?.[0]?.message?.content?.trim();
  if (res.ok && txt && txt.length > 4) {
    return { reply: txt.slice(0, 600), provider: "openrouter" };
  }
  return null;
}

export default async function handler(req, res) {
  const allowOrigin = getCorsOrigin(req);
  setCors(res, allowOrigin);

  if (req.method === "OPTIONS") {
    return res.status(allowOrigin ? 204 : 403).end();
  }

  // Health check aman (bisa dibuka langsung di browser untuk cek status)
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "giing-hd-ai-proxy",
      providers: {
        gemini: Boolean(process.env.GEMINI_API_KEY),
        groq: Boolean(process.env.GROQ_API_KEY),
        openrouter: Boolean(process.env.OPENROUTER_API_KEY)
      }
    });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  // Blokir request POST dari domain asing agar kuota API tidak dicuri
  if (!allowOrigin) {
    return res.status(403).json({ ok: false, error: "Origin not allowed" });
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  if (isRateLimited(ip)) {
    return res.status(429).json({ ok: false, error: "Too many requests" });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || typeof body !== "object") {
    return res.status(400).json({ ok: false, error: "Invalid JSON body" });
  }

  const system = String(body.system || "You are a helpful CS assistant.").slice(0, 1600);
  const prompt = String(body.prompt || "").trim().slice(0, 900);
  if (prompt.length < 2) {
    return res.status(400).json({ ok: false, error: "Empty prompt" });
  }

  const order = (process.env.PROVIDER_ORDER || "gemini,groq,openrouter")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());

  const runners = { gemini: callGemini, groq: callGroq, openrouter: callOpenRouter };
  for (const name of order) {
    const fn = runners[name];
    if (!fn) continue;
    const out = await fn(system, prompt);
    if (out && out.reply) {
      return res.status(200).json({ ok: true, reply: out.reply, provider: out.provider });
    }
  }

  return res.status(503).json({ ok: false, error: "All AI providers busy" });
    }
