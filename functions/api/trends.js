// functions/api/trends.js
import {
  USER_AGENT,
  getAllowedOrigin,
  buildCorsHeaders,
  jsonResponse,
  withHeaders,
  normalizeAndValidateQuery,
  fetchWithTimeout,
} from "./_shared.js";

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
  const parsed = normalizeAndValidateQuery(
    url.searchParams.get("q"),
    url.searchParams.get("scope") || "global"
  );
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, 400, {}, corsHeaders);
  }

  const { gdeltQuery } = parsed;

  // Normalize edge cache key (case- and whitespace-normalized query)
  const cacheUrl = new URL(url.origin + "/api/trends");
  cacheUrl.searchParams.set("q", gdeltQuery.toLowerCase());
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
  const cache = caches.default;

  const cached = await cache.match(cacheKey);
  if (cached) {
    return withHeaders(cached, { ...corsHeaders, "X-Cache": "HIT" });
  }

  // Full range of GDELT DOC 2.0 (starts January 1, 2017)
  const gdeltUrl = new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  gdeltUrl.searchParams.set("query", gdeltQuery);
  gdeltUrl.searchParams.set("mode", "TimelineVol");
  gdeltUrl.searchParams.set("startdatetime", "20170101000000");
  gdeltUrl.searchParams.set("format", "json");

  let upstream;
  try {
    upstream = await fetchWithTimeout(gdeltUrl.toString(), {
      headers: { "User-Agent": USER_AGENT },
    });
  } catch (err) {
    const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
    return jsonResponse(
      { error: isTimeout ? "GDELT request timed out. Please retry." : "Unable to reach GDELT API." },
      isTimeout ? 504 : 502,
      {},
      corsHeaders
    );
  }

  const text = await upstream.text();

  // GDELT enforces ~1 req / 5 sec and sometimes sends plain text errors
  if (upstream.status === 429 || text.includes("Please limit requests")) {
    return jsonResponse(
      { error: "GDELT rate limit reached. Please retry in 5 seconds." },
      429,
      { "Retry-After": "5", "X-Cache": "MISS" },
      corsHeaders
    );
  }

  if (!upstream.ok) {
    return jsonResponse(
      { error: `GDELT returned HTTP ${upstream.status}`, detail: text.slice(0, 180) },
      502,
      { "X-Cache": "MISS" },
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
      { "X-Cache": "MISS" },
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

  return withHeaders(cacheableResponse, { ...corsHeaders, "X-Cache": "MISS" });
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