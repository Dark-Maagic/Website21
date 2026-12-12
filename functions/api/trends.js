// api/trends.js  (or functions/api/trends.js if using Cloudflare Pages Functions)

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export async function handleTrendsRequest(request, waitUntil) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const url = new URL(request.url);
  const rawQuery = (url.searchParams.get("q") || "").trim();

  if (!rawQuery) {
    return jsonResponse({ error: "Missing query parameter ?q=" }, 400);
  }

  if (rawQuery.length > 200) {
    return jsonResponse({ error: "Query is too long (max 200 characters)." }, 400);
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
    return cached;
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
  } catch (err) {
    return jsonResponse({ error: "Unable to reach GDELT API." }, 502);
  }

  const text = await upstream.text();

  // GDELT enforces ~1 req / 5 sec and sometimes sends plain text errors
  if (upstream.status === 429 || text.includes("Please limit requests")) {
    return jsonResponse(
      { error: "GDELT rate limit reached. Please retry in 5 seconds." },
      429,
      { "Retry-After": "5" }
    );
  }

  if (!upstream.ok) {
    return jsonResponse(
      { error: `GDELT returned HTTP ${upstream.status}`, detail: text.slice(0, 180) },
      502
    );
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // GDELT sometimes responds HTTP 200 with a plain-text syntax warning
    return jsonResponse(
      { error: text.trim().slice(0, 180) || "Invalid response from GDELT." },
      400
    );
  }

  const points = data?.timeline?.[0]?.data ?? [];

  const response = jsonResponse(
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

  // Store in Cloudflare Edge Cache (non-blocking)
  if (typeof waitUntil === "function") {
    waitUntil(cache.put(cacheKey, response.clone()));
  }

  return response;
}

// 1) Cloudflare Pages Functions export (e.g., functions/api/trends.js)
export async function onRequestGet(context) {
  return handleTrendsRequest(context.request, context.waitUntil.bind(context));
}

export async function onRequestOptions(context) {
  return handleTrendsRequest(context.request, context.waitUntil.bind(context));
}

// 2) Standalone Cloudflare Worker export (e.g., api/trends.js)
export default {
  async fetch(request, env, ctx) {
    return handleTrendsRequest(request, ctx.waitUntil.bind(ctx));
  },
};