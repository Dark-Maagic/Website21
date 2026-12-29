// functions/api/coingrader.js

const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 request per 60 seconds per IP
const MAX_COOLDOWN_MAP_ENTRIES = 500;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024; // 8 MB max raw JSON request
const MAX_IMAGE_BASE64_CHARS = Math.floor(5.5 * 1024 * 1024); // ~4.1 MB decoded max per image
const UPSTREAM_TIMEOUT_MS = 25 * 1000;

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif"
]);

const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

const ipCooldownMap = new Map();

const NON_COIN_GUARDRAIL =
  "First verify that the attached image(s) clearly depict a physical coin. If not, set isCoin to false, explain why in nonCoinReason, and set grade fields to 'N/A'.";

const SYSTEM_PROMPTS = {
  both:
    `${NON_COIN_GUARDRAIL} Otherwise set isCoin to true. Attached here are images of the obverse and reverse of the same coin. Grade both the obverse and reverse according to official standards, and generate a grading report for the obverse and reverse separately, as well as an overall composite grade.`,
  obverse:
    `${NON_COIN_GUARDRAIL} Otherwise set isCoin to true. Attached here is an image of the obverse (heads) of a coin only; no reverse image was provided. Grade only the obverse according to official numismatic standards and generate a detailed grading report for the obverse. Do not estimate or fabricate a reverse grade or overall composite grade.`,
  reverse:
    `${NON_COIN_GUARDRAIL} Otherwise set isCoin to true. Attached here is an image of the reverse (tails) of a coin only; no obverse image was provided. Grade only the reverse according to official numismatic standards and generate a detailed grading report for the reverse. Do not estimate or fabricate an obverse grade or overall composite grade.`
};

// Top existing Gemini models supported by the Interactions API
const CANDIDATE_MODELS = [
  "gemini-4-argon",
  "gemini-3.8-flash"
];

const SCHEMA_FIELDS = {
  isCoin: {
    type: "boolean",
    description: "True if the attached image(s) clearly depict a coin; false otherwise."
  },
  nonCoinReason: {
    type: "string",
    description: "Brief explanation if isCoin is false; empty string if isCoin is true."
  },
  coinIdentification: {
    type: "string",
    description: "Country, denomination, year, mintmark, and variety if identifiable."
  },
  obverseGrade: {
    type: "string",
    description: "Official Sheldon scale grade for the obverse (e.g., MS-64, AU-58, XF-45, VF-30), or 'N/A' if not a coin."
  },
  obverseReport: {
    type: "string",
    description: "Detailed grading report for the obverse evaluating strike sharpness, surface preservation, luster, wear, contact marks, and eye appeal."
  },
  reverseGrade: {
    type: "string",
    description: "Official Sheldon scale grade for the reverse (e.g., MS-65, AU-58, XF-40, VF-25), or 'N/A' if not a coin."
  },
  reverseReport: {
    type: "string",
    description: "Detailed grading report for the reverse evaluating strike sharpness, surface preservation, luster, wear, contact marks, and eye appeal."
  },
  compositeGrade: {
    type: "string",
    description: "Overall official composite grade on the Sheldon scale (e.g., MS-64, AU-58), or 'N/A' if not a coin."
  },
  compositeReport: {
    type: "string",
    description: "Comprehensive composite grading report synthesizing the obverse and reverse findings into the final overall grade."
  },
  technicalTerms: {
    type: "array",
    description:
      "Up to 15 specialized numismatic or technical grading terms used in the report(s), paired with brief plain-English explanations for a non-expert.",
    items: {
      type: "object",
      properties: {
        term: {
          type: "string",
          description:
            "Exact technical term or phrase as it appears in the report (e.g., 'honest wear', 'porosity', 'die clash')."
        },
        definition: {
          type: "string",
          description: "Brief 1-sentence plain-English explanation of what the term means."
        }
      },
      required: ["term", "definition"]
    }
  }
};

function buildResponseSchema(fieldNames) {
  const properties = {};
  for (const name of fieldNames) {
    properties[name] = SCHEMA_FIELDS[name];
  }
  return {
    type: "object",
    properties,
    required: fieldNames
  };
}

const GRADING_RESPONSE_SCHEMAS = {
  both: buildResponseSchema([
    "isCoin",
    "nonCoinReason",
    "coinIdentification",
    "obverseGrade",
    "obverseReport",
    "reverseGrade",
    "reverseReport",
    "compositeGrade",
    "compositeReport",
    "technicalTerms"
  ]),
  obverse: buildResponseSchema([
    "isCoin",
    "nonCoinReason",
    "coinIdentification",
    "obverseGrade",
    "obverseReport",
    "technicalTerms"
  ]),
  reverse: buildResponseSchema([
    "isCoin",
    "nonCoinReason",
    "coinIdentification",
    "reverseGrade",
    "reverseReport",
    "technicalTerms"
  ])
};

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders
    }
  });
}

function pruneCooldownMap(now) {
  if (ipCooldownMap.size <= MAX_COOLDOWN_MAP_ENTRIES) return;
  for (const [ip, ts] of ipCooldownMap.entries()) {
    if (now - ts >= RATE_LIMIT_WINDOW_MS) {
      ipCooldownMap.delete(ip);
    }
  }
  // Hard cap fallback if all entries are still within the active 60s window
  if (ipCooldownMap.size > MAX_COOLDOWN_MAP_ENTRIES) {
    const excess = ipCooldownMap.size - MAX_COOLDOWN_MAP_ENTRIES;
    let removed = 0;
    for (const ip of ipCooldownMap.keys()) {
      ipCooldownMap.delete(ip);
      if (++removed >= excess) break;
    }
  }
}

/**
 * Checks and atomically acquires a 1-request-per-minute lock per IP using
 * isolate memory and Cloudflare's Edge Cache API (pair with WAF Rate Limiting
 * Rules or a Durable Object for strict global enforcement across POPs).
 */
async function acquireRateLimit(request, context) {
  const clientIp = request.headers.get("CF-Connecting-IP") || "anonymous-client";
  const now = Date.now();
  pruneCooldownMap(now);

  const cacheKey = new Request(`https://rate-limit.internal/coingrader/${encodeURIComponent(clientIp)}`);

  // 1. Check in-memory isolate map
  const lastHit = ipCooldownMap.get(clientIp);
  if (lastHit && now - lastHit < RATE_LIMIT_WINDOW_MS) {
    const retryAfterSeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - lastHit)) / 1000);
    return { allowed: false, retryAfterSeconds, clientIp, cacheKey };
  }

  // 2. Check Cloudflare edge cache (persists across isolates on the same POP)
  const cache = caches.default;
  const cachedResp = await cache.match(cacheKey);
  if (cachedResp) {
    const cachedTs = parseInt(await cachedResp.text(), 10);
    if (!Number.isNaN(cachedTs) && now - cachedTs < RATE_LIMIT_WINDOW_MS) {
      const retryAfterSeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - cachedTs)) / 1000);
      ipCooldownMap.set(clientIp, cachedTs);
      return { allowed: false, retryAfterSeconds, clientIp, cacheKey };
    }
  }

  // 3. Acquire lock immediately to block concurrent burst requests
  ipCooldownMap.set(clientIp, now);
  context.waitUntil(
    cache.put(
      cacheKey,
      new Response(String(now), {
        headers: { "Cache-Control": "max-age=60" }
      })
    )
  );

  return { allowed: true, retryAfterSeconds: 0, clientIp, cacheKey };
}

/**
 * Releases the acquired rate-limit lock if all upstream grading models fail,
 * so server errors do not punish the user with a 60-second lockout.
 */
function releaseRateLimit(clientIp, cacheKey, context) {
  ipCooldownMap.delete(clientIp);
  context.waitUntil(caches.default.delete(cacheKey));
}

function validateImageSide(imageObj, label) {
  if (!imageObj || typeof imageObj !== "object") {
    return { status: 400, error: `Invalid ${label} image payload.` };
  }
  if (typeof imageObj.data !== "string" || imageObj.data.length === 0) {
    return { status: 400, error: `Invalid ${label} image data.` };
  }
  if (imageObj.data.length > MAX_IMAGE_BASE64_CHARS) {
    return {
      status: 413,
      error: `${label} image exceeds the 4 MB maximum size. Please upload a smaller JPG, PNG, or WEBP file.`
    };
  }
  if (imageObj.data.startsWith("data:") || !BASE64_REGEX.test(imageObj.data)) {
    return {
      status: 400,
      error: `${label} image data must be a raw base64 string without data URL prefixes.`
    };
  }
  const mimeType = imageObj.mimeType || "image/jpeg";
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    return {
      status: 400,
      error: `Unsupported ${label} image MIME type (${mimeType}). Supported formats: JPG, PNG, WEBP, HEIC.`
    };
  }
  return null;
}

function extractInteractionText(interactionData) {
  if (typeof interactionData?.output_text === "string" && interactionData.output_text.trim()) {
    return interactionData.output_text.trim();
  }

  // Standard Interactions API `steps` array (May 2026+ GA schema)
  if (Array.isArray(interactionData?.steps)) {
    const textChunks = [];
    for (const step of interactionData.steps) {
      if (step.type === "model_output" && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item.type === "text" && typeof item.text === "string") {
            textChunks.push(item.text);
          }
        }
      }
    }
    if (textChunks.length > 0) {
      return textChunks.join("\n").trim();
    }
  }

  // Fallback for legacy `outputs` array if returned
  if (Array.isArray(interactionData?.outputs)) {
    const legacyChunks = interactionData.outputs
      .filter((o) => o.type === "text" && typeof o.text === "string")
      .map((o) => o.text);
    if (legacyChunks.length > 0) {
      return legacyChunks.join("\n").trim();
    }
  }

  return null;
}

export async function onRequestPost(context) {
  const { request, env } = context;

  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    return jsonResponse(
      { error: "Server configuration error: GEMINI_API_KEY is not set." },
      500
    );
  }

  // 1. CSRF & Content-Type enforcement (blocks cross-site text/plain quota drain)
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return jsonResponse({ error: "Content-Type must be application/json." }, 415);
  }

  const secFetchSite = request.headers.get("Sec-Fetch-Site");
  if (secFetchSite === "cross-site") {
    return jsonResponse({ error: "Cross-site requests are not permitted." }, 403);
  }

  const origin = request.headers.get("Origin");
  if (origin) {
    const expectedOrigin = new URL(request.url).origin;
    if (origin !== expectedOrigin) {
      return jsonResponse({ error: "Origin not permitted." }, 403);
    }
  }

  // 2. Enforce payload size limits before reading/parsing body
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const declaredBytes = parseInt(contentLengthHeader, 10);
    if (!Number.isNaN(declaredBytes) && declaredBytes > MAX_REQUEST_BYTES) {
      return jsonResponse(
        { error: "Request payload too large. Maximum combined payload size is 8 MB." },
        413
      );
    }
  }

  // 3. Check and acquire rate-limit lock before parsing body or calling upstream
  const rateCheck = await acquireRateLimit(request, context);
  if (!rateCheck.allowed) {
    return jsonResponse(
      {
        error: `Rate limit active: Maximum 1 grading request per minute. Please wait ${rateCheck.retryAfterSeconds}s.`,
        retryAfterSeconds: rateCheck.retryAfterSeconds
      },
      429,
      { "Retry-After": String(rateCheck.retryAfterSeconds) }
    );
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch (_) {
    releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
    return jsonResponse({ error: "Failed to read request body." }, 400);
  }

  if (rawBody.length > MAX_REQUEST_BYTES) {
    releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
    return jsonResponse(
      { error: "Request payload too large. Maximum combined payload size is 8 MB." },
      413
    );
  }

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch (_) {
    releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
    return jsonResponse({ error: "Invalid JSON request body." }, 400);
  }

  const obverse = body?.obverse;
  const reverse = body?.reverse;
  const hasObverse = Boolean(obverse?.data);
  const hasReverse = Boolean(reverse?.data);

  if (!hasObverse && !hasReverse) {
    releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
    return jsonResponse(
      { error: "At least one coin image (obverse or reverse) is required." },
      400
    );
  }

  const obverseValidationError = hasObverse ? validateImageSide(obverse, "Obverse") : null;
  if (obverseValidationError) {
    releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
    return jsonResponse({ error: obverseValidationError.error }, obverseValidationError.status);
  }

  const reverseValidationError = hasReverse ? validateImageSide(reverse, "Reverse") : null;
  if (reverseValidationError) {
    releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
    return jsonResponse({ error: reverseValidationError.error }, reverseValidationError.status);
  }

  const mode = hasObverse && hasReverse ? "both" : hasObverse ? "obverse" : "reverse";

  const promptLead = {
    both: "The first image below is the OBVERSE of the coin, and the second image is the REVERSE of the same coin.",
    obverse: "The image below is the OBVERSE (heads) of the coin. Evaluate and grade only the obverse.",
    reverse: "The image below is the REVERSE (tails) of the coin. Evaluate and grade only the reverse."
  };

  const inputParts = [{ type: "text", text: promptLead[mode] }];
  if (hasObverse) {
    inputParts.push({
      type: "image",
      data: obverse.data,
      mime_type: obverse.mimeType || "image/jpeg"
    });
  }
  if (hasReverse) {
    inputParts.push({
      type: "image",
      data: reverse.data,
      mime_type: reverse.mimeType || "image/jpeg"
    });
  }

  let lastErrorDetails = null;

  for (const model of CANDIDATE_MODELS) {
    try {
      const interactionPayload = {
        model,
        system_instruction: SYSTEM_PROMPTS[mode],
        input: inputParts,
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: GRADING_RESPONSE_SCHEMAS[mode]
        },
        store: false
      };

      const geminiResponse = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/interactions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
            "Api-Revision": "2026-05-20"
          },
          body: JSON.stringify(interactionPayload),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
        }
      );

      const responseText = await geminiResponse.text();
      let interactionData;
      try {
        interactionData = JSON.parse(responseText);
      } catch (_) {
        lastErrorDetails = {
          model,
          status: geminiResponse.status,
          message: "Non-JSON response from Gemini Interactions API"
        };
        continue;
      }

      if (!geminiResponse.ok) {
        lastErrorDetails = { model, status: geminiResponse.status, error: interactionData };
        continue;
      }

      const rawText = extractInteractionText(interactionData);
      if (!rawText) {
        lastErrorDetails = { model, message: "Empty output from Interactions API" };
        continue;
      }

      const parsedReport = JSON.parse(rawText);

      return jsonResponse({
        mode,
        modelUsed: model,
        interactionId: interactionData.id || null,
        ...parsedReport
      });
    } catch (err) {
      lastErrorDetails = { model, message: err.message };
    }
  }

  // Roll back rate-limit lock on upstream failure and log details server-side only
  releaseRateLimit(rateCheck.clientIp, rateCheck.cacheKey, context);
  console.error("CoinGrader upstream failure:", JSON.stringify(lastErrorDetails));

  return jsonResponse(
    { error: "Unable to grade the coin image(s) right now. Please try again shortly." },
    502
  );
}