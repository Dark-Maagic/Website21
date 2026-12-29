// functions/api/_shared.js
// Leading underscore ensures Cloudflare Pages Functions does not expose this file as a route.

export const USER_AGENT = "GabrielForman-MediaFrequencyExplorer/1.0";
export const UPSTREAM_TIMEOUT_MS = 10000;

export function getAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null; // Same-origin GET requests often omit Origin

  const reqOrigin = new URL(request.url).origin;
  if (origin === reqOrigin) return origin;

  // Configure comma-separated origins in Cloudflare env vars / .dev.vars
  // e.g. ALLOWED_ORIGINS="https://gabrielforman.com,https://www.gabrielforman.com"
  // For local development, add http://localhost:8788 in .dev.vars only.
  const configured = String(env?.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (configured.includes(origin)) return origin;

  return false; // Explicitly disallowed cross-origin request
}

export function buildCorsHeaders(allowedOrigin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "X-Cache, Retry-After",
    Vary: "Origin",
  };
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
  }
  return headers;
}

export function jsonResponse(body, status = 200, extraHeaders = {}, corsHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

export function withHeaders(response, extraHeaders) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function normalizeAndValidateQuery(rawInput, rawScope = "global") {
  const normalized = String(rawInput || "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return { error: "Missing query parameter ?q=" };
  }
  if (normalized.length > 200) {
    return { error: "Query is too long (max 200 characters)." };
  }

  const scope = ["global", "eng", "us"].includes(rawScope) ? rawScope : "global";

  // Auto-quote multi-word phrases unless the user explicitly supplied operators/filters
  const hasOperators = /["()]|\bOR\b|\bAND\b|:/.test(normalized);
  const baseQuery =
    hasOperators || !normalized.includes(" ") ? normalized : `"${normalized}"`;

  let gdeltQuery = baseQuery;
  if (scope === "eng" && !/\bsourcelang:/i.test(gdeltQuery)) {
    gdeltQuery = `${gdeltQuery} sourcelang:eng`;
  } else if (scope === "us" && !/\bsourcecountry:/i.test(gdeltQuery)) {
    gdeltQuery = `${gdeltQuery} sourcecountry:US`;
  }

  return { gdeltQuery, scope };
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}