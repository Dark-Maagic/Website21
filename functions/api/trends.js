// functions/api/trends.js

function getAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null; // Same-origin GET requests often omit Origin

  const reqOrigin = new URL(request.url).origin;
  if (origin === reqOrigin) return origin;

  // Allow local development servers
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return origin;
  }

  // Optional comma-separated allowlist in Cloudflare Pages/Workers env vars
  // e.g. ALLOWED_ORIGINS="https://gabrielforman.com,https://www.gabrielforman.com"
  const configured = String(env?.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (configured.includes(origin)) return origin;

  return false; // Explicitly disallowed cross-origin request
}

function buildCorsHeaders(allowedOrigin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
  }
  return headers;
}

function jsonResponse(body, status = 200, extraHeaders = {}, corsHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function withCorsHeaders(response, corsHeaders) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleTrendsRequest(request, env, waitUntil) {
  const allowedOrigin = getAllowedOrigin(request, env);
  if (allowedOrigin === false) {
    return jsonResponse({ error: "Origin not allowed." }, 403, { Vary: "Origin" });
  }

  const corsHeaders = buildCorsHeaders(allowedOrigin);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405, {}, corsHeaders);
  }

  const url = new URL(request.url);
  const rawQuery = (url.searchParams.get("q") || "").trim();

  if (!rawQuery) {
    return jsonResponse({ error: "Missing query parameter ?q=" }, 400, {}, corsHeaders);
  }

  if (rawQuery.length > 200) {
    return jsonResponse(
      { error: "Query is too long (max 200 characters)." },
      400,
      {},
      corsHeaders
    );
  }

  // Auto-quote multi-word phrases unless the user explicitly supplied operators/filters
  const hasOperators = /["()]|\bOR\b|\bAND\b|:/.test(rawQuery);
  const gdeltQuery =
    hasOperators || !rawQuery.includes(" ") ? rawQuery : `"${rawQuery}"`;

  // Normalize edge cache key (case-insensitive query)
  const cacheUrl = new URL(url.origin + "/api/trends");
  cacheUrl.searchParams.set("q", gdeltQuery.toLowerCase());
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
  const cache = caches.default;

  const cached = await cache.match(cacheKey);
  if (cached) {
    return withCorsHeaders(cached, corsHeaders);
  }

  // Full range of GDELT DOC 2.0 (starts January 1, 2017)
  const gdeltUrl = new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  gdeltUrl.searchParams.set("query", gdeltQuery);
  gdeltUrl.searchParams.set("mode", "TimelineVol");
  gdeltUrl.searchParams.set("startdatetime", "20170101000000");
  gdeltUrl.searchParams.set("format", "json");

  let upstream;
  try {
    upstream = await fetch(gdeltUrl.toString(), {
      headers: {
        "User-Agent": "GabrielForman-MediaFrequencyExplorer/1.0",
      },
    });
  } catch {
    return jsonResponse({ error: "Unable to reach GDELT API." }, 502, {}, corsHeaders);
  }

  const text = await upstream.text();

  // GDELT enforces ~1 req / 5 sec and sometimes sends plain text errors
  if (upstream.status === 429 || text.includes("Please limit requests")) {
    return jsonResponse(
      { error: "GDELT rate limit reached. Please retry in 5 seconds." },
      429,
      { "Retry-After": "5" },
      corsHeaders
    );
  }

  if (!upstream.ok) {
    return jsonResponse(
      { error: `GDELT returned HTTP ${upstream.status}`, detail: text.slice(0, 180) },
      502,
      {},
      corsHeaders
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // GDELT sometimes responds HTTP 200 with a plain-text syntax warning
    return jsonResponse(
      { error: text.trim().slice(0, 180) || "Invalid response from GDELT." },
      400,
      {},
      corsHeaders
    );
  }

  const points = data?.timeline?.[0]?.data ?? [];

  const cacheableResponse = jsonResponse(
    {
      query: gdeltQuery,
      start: "2017-01-01",
      points,
    },
    200,
    {
      // Cache valid responses at Cloudflare edge for 6 hours
      "Cache-Control": "public, max-age=21600, s-maxage=21600",
    }
  );

  // Store clean response in Cloudflare Edge Cache (non-blocking)
  if (typeof waitUntil === "function") {
    waitUntil(cache.put(cacheKey, cacheableResponse.clone()));
  }

  return withCorsHeaders(cacheableResponse, corsHeaders);
}

// 1) Cloudflare Pages Functions export (functions/api/trends.js)
export async function onRequestGet(context) {
  return handleTrendsRequest(context.request, context.env, context.waitUntil.bind(context));
}

export async function onRequestOptions(context) {
  return handleTrendsRequest(context.request, context.env, context.waitUntil.bind(context));
}

// 2) Standalone Cloudflare Worker export (api/trends.js)
export default {
  async fetch(request, env, ctx) {
    return handleTrendsRequest(request, env, ctx.waitUntil.bind(ctx));
  },
};