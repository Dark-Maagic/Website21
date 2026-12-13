// functions/api/coingrader.js

const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 request per 60 seconds per user
const ipCooldownMap = new Map();

const SYSTEM_PROMPTS = {
  both:
    "Attached here are images of the obverse and reverse of the same coin. Grade both the obverse and reverse according to official standards, and generate a grading report for the obverse and reverse separately, as well as an overall composite grade.",
  obverse:
    "Attached here is an image of the obverse (heads) of a coin only; no reverse image was provided. Grade only the obverse according to official numismatic standards and generate a detailed grading report for the obverse. Do not estimate or fabricate a reverse grade or overall composite grade.",
  reverse:
    "Attached here is an image of the reverse (tails) of a coin only; no obverse image was provided. Grade only the reverse according to official numismatic standards and generate a detailed grading report for the reverse. Do not estimate or fabricate an obverse grade or overall composite grade."
};

// Top existing Gemini models supported by the Interactions API
const CANDIDATE_MODELS = [
  "gemini-4-argon",
  "gemini-3.8-flash"
];

const TECHNICAL_TERMS_SCHEMA = {
  type: "array",
  description:
    "List of specialized numismatic or technical grading terms used anywhere in the grading report(s), paired with brief plain-English explanations for a non-expert.",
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
};

const GRADING_RESPONSE_SCHEMAS = {
  both: {
    type: "object",
    properties: {
      coinIdentification: {
        type: "string",
        description: "Country, denomination, year, mintmark, and variety if identifiable from the obverse and reverse."
      },
      obverseGrade: {
        type: "string",
        description: "Official Sheldon scale grade for the obverse (e.g., MS-64, AU-58, XF-45, VF-30)."
      },
      obverseReport: {
        type: "string",
        description: "Detailed grading report for the obverse evaluating strike sharpness, surface preservation, luster, wear, contact marks, and eye appeal."
      },
      reverseGrade: {
        type: "string",
        description: "Official Sheldon scale grade for the reverse (e.g., MS-65, AU-58, XF-40, VF-25)."
      },
      reverseReport: {
        type: "string",
        description: "Detailed grading report for the reverse evaluating strike sharpness, surface preservation, luster, wear, contact marks, and eye appeal."
      },
      compositeGrade: {
        type: "string",
        description: "Overall official composite grade on the Sheldon scale (e.g., MS-64, AU-58)."
      },
      compositeReport: {
        type: "string",
        description: "Comprehensive composite grading report synthesizing the obverse and reverse findings into the final overall grade."
      },
      technicalTerms: TECHNICAL_TERMS_SCHEMA
    },
    required: [
      "coinIdentification",
      "obverseGrade",
      "obverseReport",
      "reverseGrade",
      "reverseReport",
      "compositeGrade",
      "compositeReport",
      "technicalTerms"
    ]
  },

  obverse: {
    type: "object",
    properties: {
      coinIdentification: {
        type: "string",
        description: "Country, denomination, year, mintmark, and variety if identifiable from the obverse."
      },
      obverseGrade: {
        type: "string",
        description: "Official Sheldon scale grade for the obverse (e.g., MS-64, AU-58, XF-45, VF-30)."
      },
      obverseReport: {
        type: "string",
        description: "Detailed grading report for the obverse evaluating strike sharpness, surface preservation, luster, wear, contact marks, and eye appeal."
      },
      technicalTerms: TECHNICAL_TERMS_SCHEMA
    },
    required: [
      "coinIdentification",
      "obverseGrade",
      "obverseReport",
      "technicalTerms"
    ]
  },

  reverse: {
    type: "object",
    properties: {
      coinIdentification: {
        type: "string",
        description: "Country, denomination, year, mintmark, and variety if identifiable from the reverse."
      },
      reverseGrade: {
        type: "string",
        description: "Official Sheldon scale grade for the reverse (e.g., MS-65, AU-58, XF-40, VF-25)."
      },
      reverseReport: {
        type: "string",
        description: "Detailed grading report for the reverse evaluating strike sharpness, surface preservation, luster, wear, contact marks, and eye appeal."
      },
      technicalTerms: TECHNICAL_TERMS_SCHEMA
    },
    required: [
      "coinIdentification",
      "reverseGrade",
      "reverseReport",
      "technicalTerms"
    ]
  }
};

/**
 * Checks and records a 1-request-per-minute rate limit per user IP
 * using both isolate memory and Cloudflare's Edge Cache API.
 */
async function checkRateLimit(request) {
  const clientIp =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "anonymous-client";

  const now = Date.now();

  // 1. Check in-memory isolate map
  const lastHit = ipCooldownMap.get(clientIp);
  if (lastHit && now - lastHit < RATE_LIMIT_WINDOW_MS) {
    const retryAfterSeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - lastHit)) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  // 2. Check Cloudflare edge cache (persists across isolates on the same POP)
  const cache = caches.default;
  const cacheKey = new Request(`https://rate-limit.internal/coingrader/${encodeURIComponent(clientIp)}`);
  const cachedResp = await cache.match(cacheKey);

  if (cachedResp) {
    const cachedTs = parseInt(await cachedResp.text(), 10);
    if (!Number.isNaN(cachedTs) && now - cachedTs < RATE_LIMIT_WINDOW_MS) {
      const retryAfterSeconds = Math.ceil((RATE_LIMIT_WINDOW_MS - (now - cachedTs)) / 1000);
      ipCooldownMap.set(clientIp, cachedTs);
      return { allowed: false, retryAfterSeconds };
    }
  }

  // Record timestamp for this IP
  ipCooldownMap.set(clientIp, now);
  await cache.put(
    cacheKey,
    new Response(String(now), {
      headers: { "Cache-Control": "max-age=60" }
    })
  );

  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * Extracts text output from the Gemini Interactions API response structure.
 */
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
    return new Response(
      JSON.stringify({ error: "Server configuration error: GEMINI_API_KEY is not set in Cloudflare environment variables." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return new Response(
      JSON.stringify({ error: "Invalid JSON request body." }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const obverse = body?.obverse;
  const reverse = body?.reverse;
  const hasObverse = Boolean(obverse?.data);
  const hasReverse = Boolean(reverse?.data);

  if (!hasObverse && !hasReverse) {
    return new Response(
      JSON.stringify({ error: "At least one coin image (obverse or reverse) is required." }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  // Enforce 1 request per minute per user
  const rateCheck = await checkRateLimit(request);
  if (!rateCheck.allowed) {
    return new Response(
      JSON.stringify({
        error: `Rate limit active: Maximum 1 grading request per minute. Please wait ${rateCheck.retryAfterSeconds}s.`,
        retryAfterSeconds: rateCheck.retryAfterSeconds
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(rateCheck.retryAfterSeconds)
        }
      }
    );
  }

  const mode = hasObverse && hasReverse ? "both" : hasObverse ? "obverse" : "reverse";

  let inputParts;
  if (mode === "both") {
    inputParts = [
      {
        type: "text",
        text: "The first image below is the OBVERSE of the coin, and the second image is the REVERSE of the same coin."
      },
      {
        type: "image",
        data: obverse.data,
        mime_type: obverse.mimeType || "image/jpeg"
      },
      {
        type: "image",
        data: reverse.data,
        mime_type: reverse.mimeType || "image/jpeg"
      }
    ];
  } else if (mode === "obverse") {
    inputParts = [
      {
        type: "text",
        text: "The image below is the OBVERSE (heads) of the coin. Evaluate and grade only the obverse."
      },
      {
        type: "image",
        data: obverse.data,
        mime_type: obverse.mimeType || "image/jpeg"
      }
    ];
  } else {
    inputParts = [
      {
        type: "text",
        text: "The image below is the REVERSE (tails) of the coin. Evaluate and grade only the reverse."
      },
      {
        type: "image",
        data: reverse.data,
        mime_type: reverse.mimeType || "image/jpeg"
      }
    ];
  }

  let lastErrorDetails = null;

  // Call the Gemini Interactions API (https://generativelanguage.googleapis.com/v1beta/interactions)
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
          body: JSON.stringify(interactionPayload)
        }
      );

      const interactionData = await geminiResponse.json();

      if (!geminiResponse.ok) {
        lastErrorDetails = interactionData;
        continue; // Try fallback model if primary model is unavailable on this key tier
      }

      const rawText = extractInteractionText(interactionData);
      if (!rawText) {
        lastErrorDetails = { message: "Empty output from Interactions API", interactionData };
        continue;
      }

      const parsedReport = JSON.parse(rawText);

      return new Response(
        JSON.stringify({
          mode,
          modelUsed: model,
          interactionId: interactionData.id || null,
          ...parsedReport
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" }
        }
      );
    } catch (err) {
      lastErrorDetails = { message: err.message };
    }
  }

  return new Response(
    JSON.stringify({
      error: "Gemini Interactions API failed to grade the coin image(s).",
      details: lastErrorDetails
    }),
    { status: 502, headers: { "Content-Type": "application/json" } }
  );
}