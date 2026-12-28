// functions/api/headlines.js

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "\u2013",
  mdash: "\u2014",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  hellip: "\u2026",
};

function getAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null;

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

  return false;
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

function isValidIsoDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === dateStr;
}

function decodeXml(str) {
  const unwrapped = String(str || "").replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1");
  // Single-pass decoding for named, decimal (&#8217;), and hex (&#x2019;) entities
  return unwrapped.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, entity) => {
      if (entity[0] === "#") {
        const isHex = entity[1] === "x" || entity[1] === "X";
        const codePoint = parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
          try {
            return String.fromCodePoint(codePoint);
          } catch {
            return match;
          }
        }
        return match;
      }
      const mapped = NAMED_ENTITIES[entity.toLowerCase()];
      return mapped !== undefined ? mapped : match;
    }
  );
}

function dedupeTitles(articles, limit = 15) {
  const seen = new Set();
  const titles = [];
  for (const a of articles) {
    const t = String(a.title || "").trim();
    const key = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!t || !key || seen.has(key)) continue;
    seen.add(key);
    titles.push(t);
    if (titles.length >= limit) break;
  }
  return titles;
}

async function fetchGdeltHeadlines(gdeltQuery, yyyymmdd) {
  const gdeltUrl = new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  gdeltUrl.searchParams.set("query", gdeltQuery);
  gdeltUrl.searchParams.set("mode", "ArtList");
  gdeltUrl.searchParams.set("format", "json");
  gdeltUrl.searchParams.set("sort", "HybridRel");
  gdeltUrl.searchParams.set("maxrecords", "40");
  gdeltUrl.searchParams.set("startdatetime", `${yyyymmdd}000000`);
  gdeltUrl.searchParams.set("enddatetime", `${yyyymmdd}235959`);

  let upstream;
  try {
    upstream = await fetch(gdeltUrl.toString(), {
      headers: { "User-Agent": "GabrielForman-MediaFrequencyExplorer/1.0" },
    });
  } catch {
    return { articles: [], rateLimited: false };
  }

  const text = await upstream.text();
  if (upstream.status === 429 || text.includes("Please limit requests")) {
    return { articles: [], rateLimited: true };
  }
  if (!upstream.ok) {
    return { articles: [], rateLimited: false };
  }

  try {
    const data = JSON.parse(text);
    const list = Array.isArray(data?.articles) ? data.articles : [];
    const articles = list
      .filter((a) => a?.title && a?.url)
      .map((a) => ({
        title: String(a.title).trim(),
        url: String(a.url).trim(),
        domain: String(a.domain || "").trim(),
        seendate: String(a.seendate || `${yyyymmdd}T000000Z`).trim(),
      }));
    return { articles, rateLimited: false };
  } catch {
    return { articles: [], rateLimited: false };
  }
}

async function fetchGoogleNewsFallback(gdeltQuery, dateStr, yyyymmdd) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const prev = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);

  // Strip GDELT-specific filters Google News does not understand
  const cleanQuery = gdeltQuery.replace(/\b(sourcelang|sourcecountry):\S+/gi, "").trim();
  const rssUrl = new URL("https://news.google.com/rss/search");
  rssUrl.searchParams.set("q", `${cleanQuery} after:${prev} before:${next}`);
  rssUrl.searchParams.set("hl", "en-US");
  rssUrl.searchParams.set("gl", "US");
  rssUrl.searchParams.set("ceid", "US:en");

  try {
    const res = await fetch(rssUrl.toString(), {
      headers: { "User-Agent": "GabrielForman-MediaFrequencyExplorer/1.0" },
    });
    if (!res.ok) return [];

    const xml = await res.text();
    const articles = [];
    for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const block = match[1];
      const title = decodeXml((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "").trim();
      const link = decodeXml((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "").trim();
      const domain = decodeXml((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || "").trim();

      if (title && link) {
        articles.push({ title, url: link, domain, seendate: `${yyyymmdd}T000000Z` });
      }
      if (articles.length >= 25) break;
    }
    return articles;
  } catch {
    return [];
  }
}

async function summarizeSpike(env, gdeltQuery, dateStr, articles) {
  if (!env?.AI || !articles.length) return null;

  const titles = dedupeTitles(articles, 15);
  if (!titles.length) return null;

  const cleanTopic = gdeltQuery.replace(/\b(sourcelang|sourcecountry):\S+/gi, "").trim();

  try {
    const result = await env.AI.run("@cf/google/gemma-4-26b-a4b-it", {
      messages: [
        {
          role: "system",
          content:
            "You summarize news spikes. Based only on the provided headlines, write one crisp, neutral sentence (max 28 words) explaining the main event driving coverage. Return only that sentence with no preamble or surrounding quotes.",
        },
        {
          role: "user",
          content:
            `Topic: ${cleanTopic}\nDate: ${dateStr}\nHeadlines:\n` +
            titles.map((t) => `- ${t}`).join("\n"),
        },
      ],
      max_completion_tokens: 120,
      chat_template_kwargs: { enable_thinking: false },
    });

    const summary = (result?.choices?.[0]?.message?.content ?? result?.response ?? "").trim();
    return summary || null;
  } catch {
    // Graceful degradation: still return headlines if AI hits quota or errors
    return null;
  }
}

export async function handleHeadlinesRequest(request, env, waitUntil) {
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
  const dateStr = (url.searchParams.get("date") || "").trim();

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
  if (!isValidIsoDate(dateStr)) {
    return jsonResponse(
      { error: "Invalid ?date= parameter (expected YYYY-MM-DD)." },
      400,
      {},
      corsHeaders
    );
  }

  const hasOperators = /["()]|\bOR\b|\bAND\b|:/.test(rawQuery);
  const gdeltQuery =
    hasOperators || !rawQuery.includes(" ") ? rawQuery : `"${rawQuery}"`;

  // Normalized edge cache key
  const cacheUrl = new URL(url.origin + "/api/headlines");
  cacheUrl.searchParams.set("q", gdeltQuery.toLowerCase());
  cacheUrl.searchParams.set("date", dateStr);
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
  const cache = caches.default;

  // Serve edge-cached responses without consuming rate-limit or Workers AI quota
  const cached = await cache.match(cacheKey);
  if (cached) {
    return withCorsHeaders(cached, corsHeaders);
  }

  // Optional Cloudflare Workers Rate Limiting binding to protect Workers AI quota.
  // Pair with a Cloudflare Dashboard WAF Rate Limiting rule on /api/headlines, or bind
  // HEADLINES_LIMITER in wrangler.toml (e.g. 15 uncached requests per 60 seconds per IP).
  if (env?.HEADLINES_LIMITER?.limit) {
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.HEADLINES_LIMITER.limit({ key: `headlines:${clientIp}` });
    if (!success) {
      return jsonResponse(
        { error: "Too many uncached headline requests. Please wait a moment." },
        429,
        { "Retry-After": "15" },
        corsHeaders
      );
    }
  }

  const yyyymmdd = dateStr.replaceAll("-", "");

  // 1) Try GDELT ArtList first
  let { articles, rateLimited } = await fetchGdeltHeadlines(gdeltQuery, yyyymmdd);
  let source = "GDELT ArtList";

  // 2) Fallback to Google News RSS if GDELT is empty or rate-limited
  if (!articles.length) {
    const rssArticles = await fetchGoogleNewsFallback(gdeltQuery, dateStr, yyyymmdd);
    if (rssArticles.length) {
      articles = rssArticles;
      source = "Google News RSS";
    } else if (rateLimited) {
      return jsonResponse(
        { error: "GDELT rate limit reached. Please retry in 5 seconds." },
        429,
        { "Retry-After": "5" },
        corsHeaders
      );
    }
  }

  // 3) Summarize with Workers AI ("Why It Spiked")
  // Skip AI invocation for obvious cross-site hotlinks (still returns headlines)
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  const allowAi =
    !fetchSite ||
    fetchSite === "same-origin" ||
    fetchSite === "same-site" ||
    Boolean(allowedOrigin);

  const summary = allowAi
    ? await summarizeSpike(env, gdeltQuery, dateStr, articles)
    : null;

  // Cache 24h when complete; shorter TTL if AI wasn't bound or returned null transiently
  let maxAge = 86400;
  if (articles.length && !summary) {
    maxAge = env?.AI ? 600 : 3600;
  }

  const cacheableResponse = jsonResponse(
    {
      query: gdeltQuery,
      date: dateStr,
      source,
      summary,
      articles,
    },
    200,
    { "Cache-Control": `public, max-age=${maxAge}, s-maxage=${maxAge}` }
  );

  if (typeof waitUntil === "function") {
    waitUntil(cache.put(cacheKey, cacheableResponse.clone()));
  }

  return withCorsHeaders(cacheableResponse, corsHeaders);
}

// 1) Cloudflare Pages Functions export (functions/api/headlines.js)
export async function onRequestGet(context) {
  return handleHeadlinesRequest(context.request, context.env, context.waitUntil.bind(context));
}

export async function onRequestOptions(context) {
  return handleHeadlinesRequest(context.request, context.env, context.waitUntil.bind(context));
}

// 2) Standalone Cloudflare Worker export (if deployed separately on /api/headlines)
export default {
  async fetch(request, env, ctx) {
    return handleHeadlinesRequest(request, env, ctx.waitUntil.bind(ctx));
  },
};