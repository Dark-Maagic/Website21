// Pre-allocated Base64 helper (uses native V8 Uint8Array.toBase64 when available,
// falling back to 32KB chunked String.fromCharCode to avoid O(N^2) string concatenation)
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  if (typeof bytes.toBase64 === "function") {
    return bytes.toBase64();
  }
  const CHUNK_SIZE = 0x8000;
  const chunks = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    chunks.push(
      String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK_SIZE))
    );
  }
  return btoa(chunks.join(""));
}

// Rotating library of cat photo IDs on Unsplash (index order matches demo.html)
const CAT_PHOTO_IDS = [
  "photo-1514888286974-6c03e2ca1dba",
  "photo-1543852786-1cf6624b9987",
  "photo-1533738363-b7f9aef128ce",
  "photo-1573865526739-10659fec78a5",
  "photo-1518791841217-8f162f1e1131",
  "photo-1561948955-570b270e7c36",
  "photo-1495360010541-f48722b34f7d",
  "photo-1513360375582-619d49866d99",
  "photo-1574158622682-e40e69881006",
  "photo-1478098711619-5ab0b478d6e6",
  "photo-1535930891776-0c2dfb7fda1a",
  "photo-1519052537078-e6302a4968d4",
];

// Active Flash model hierarchy with each model's lowest-latency thinking_level
// Note: gemini-3.8-flash minimum supported thinking_level is "low" ("minimal" returns 400).
const MODEL_HIERARCHY = [
  { id: "gemini-3.8-flash", thinkingLevel: "low" },
  { id: "gemini-3.6-flash", thinkingLevel: "minimal" },
  { id: "gemini-3.5-flash-lite", thinkingLevel: "minimal" },
  { id: "gemini-3.1-flash-lite", thinkingLevel: "minimal" },
];

const EDGE_CACHE_TTL_SECONDS = 86400; // 24 hours per photo index
const OVERALL_DEADLINE_MS = 20000;
const PER_MODEL_TIMEOUT_MS = 12000;

const SYSTEM_INSTRUCTION =
  "You are a fast, precision geometric SVG illustrator. " +
  "Output ONLY raw, valid <svg>...</svg> markup. " +
  "Never output markdown code fences, explanations, or XML comments. " +
  "Keep the SVG concise (under 3500 characters) using integer coordinates, clean <defs> gradients, and 25 to 45 layered vector shapes (<polygon>, <path>, <ellipse>, <circle>, <rect>).";

const USER_PROMPT =
  'Recreate this cat photo as an expressive, standalone geometric SVG illustration with viewBox="0 0 400 400" width="100%" height="100%". ' +
  "Accurately capture the background palette/lighting, the cat's exact posture, fur markings, ears, eyes, nose, and whiskers.";

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function sanitizeSvg(rawText) {
  const cleaned = rawText
    .replace(/```(?:html|svg|xml)?/gi, "")
    .replace(/```/g, "")
    .trim();

  const svgMatch = cleaned.match(/<svg[\s\S]*<\/svg>/i);
  if (!svgMatch) return null;

  let svg = svgMatch[0]
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript:/gi, "");

  if (!/\bxmlns=/.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  return svg;
}

export async function onRequestGet(context) {
  // Reject cross-site browser requests while allowing localhost, preview, and same-origin production calls
  if (context.request.headers.get("Sec-Fetch-Site") === "cross-site") {
    return jsonResponse({ error: "Forbidden." }, 403);
  }

  const startTime = Date.now();
  const apiKey = context.env.GEMINI_API_KEY;

  if (!apiKey) {
    console.error("GEMINI_API_KEY is not configured in Cloudflare environment.");
    return jsonResponse({ error: "Service temporarily unavailable." }, 500);
  }

  const url = new URL(context.request.url);
  const requestedIndex = parseInt(url.searchParams.get("index"), 10);
  const index =
    !Number.isNaN(requestedIndex) && requestedIndex >= 0
      ? requestedIndex % CAT_PHOTO_IDS.length
      : Math.floor(Math.random() * CAT_PHOTO_IDS.length);

  // 1. Check Cloudflare Edge Cache first (canonicalized by photo index)
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(
    `${url.origin}/api/gemini?v=1&index=${index}`,
    { method: "GET" }
  );

  if (cache) {
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      const hitResponse = new Response(cachedResponse.body, cachedResponse);
      hitResponse.headers.set("X-Cache", "HIT");
      return hitResponse;
    }
  }

  const photoId = CAT_PHOTO_IDS[index];
  const sourceImageUrl = `https://images.unsplash.com/${photoId}?auto=format&fit=crop&w=700&q=80`;
  const visionImageUrl = `https://images.unsplash.com/${photoId}?auto=format&fit=crop&w=384&q=70`;

  try {
    // 2. Fetch compact image with Cloudflare Edge Caching enabled
    const imageResponse = await fetch(visionImageUrl, {
      cf: {
        cacheEverything: true,
        cacheTtl: EDGE_CACHE_TTL_SECONDS,
      },
      headers: {
        "User-Agent": "Cloudflare-Workers-Image-Ingest/1.0",
        Accept: "image/jpeg,image/*;q=0.8",
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!imageResponse.ok) {
      console.error(`Source image fetch failed: HTTP ${imageResponse.status}`);
      return jsonResponse({ error: "Unable to load source image." }, 502);
    }

    const imageBuffer = await imageResponse.arrayBuffer();
    const base64Image = arrayBufferToBase64(imageBuffer);

    const interactionsUrl =
      "https://generativelanguage.googleapis.com/v1beta/interactions";
    let lastStatus = 503;
    let interactionData = null;
    let successfulModel = null;

    // 3. Iterate through fallback models with an overall deadline and smart retry rules
    for (const modelConfig of MODEL_HIERARCHY) {
      const remainingMs = OVERALL_DEADLINE_MS - (Date.now() - startTime);
      if (remainingMs <= 1000) break;

      const attemptTimeout = Math.min(PER_MODEL_TIMEOUT_MS, remainingMs);

      try {
        const geminiResponse = await fetch(interactionsUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          signal: AbortSignal.timeout(attemptTimeout),
          body: JSON.stringify({
            model: modelConfig.id,
            store: false,
            system_instruction: SYSTEM_INSTRUCTION,
            generation_config: {
              thinking_level: modelConfig.thinkingLevel,
              max_output_tokens: 4096,
            },
            input: [
              {
                type: "text",
                text: USER_PROMPT,
              },
              {
                type: "image",
                mime_type: "image/jpeg",
                data: base64Image,
                resolution: "low",
              },
            ],
          }),
        });

        lastStatus = geminiResponse.status;

        if (geminiResponse.ok) {
          const data = await geminiResponse.json();
          if (data.status !== "failed" && data.status !== "incomplete") {
            interactionData = data;
            successfulModel = modelConfig.id;
            break;
          }
          console.error(`Model ${modelConfig.id} returned status=${data.status}`);
        } else {
          const errText = await geminiResponse.text();
          console.error(
            `Model ${modelConfig.id} failed (${geminiResponse.status}): ${errText.slice(0, 300)}`
          );

          // Stop immediately on non-retryable client errors (400/401/403/404); retry only 429 & 5xx
          if (
            geminiResponse.status >= 400 &&
            geminiResponse.status < 500 &&
            geminiResponse.status !== 429
          ) {
            break;
          }
        }
      } catch (fetchErr) {
        console.error(`Model ${modelConfig.id} exception:`, fetchErr.message);
      }
    }

    if (!successfulModel || !interactionData) {
      const clientStatus = lastStatus === 429 ? 429 : 503;
      return jsonResponse(
        {
          error:
            clientStatus === 429
              ? "Synthesis service is busy. Please try again shortly."
              : "Vector synthesis failed across available models.",
        },
        clientStatus,
        { "Cache-Control": "no-store" }
      );
    }

    // 4. Extract and sanitize <svg> markup from Interactions API response
    const rawText =
      interactionData.steps
        ?.filter((step) => step.type === "model_output")
        .flatMap((step) => step.content || [])
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("") ||
      interactionData.output_text ||
      "";

    const sanitizedSvg = sanitizeSvg(rawText);
    if (!sanitizedSvg) {
      console.error("Model output did not contain a valid <svg> block.");
      return jsonResponse(
        { error: "Generated illustration was invalid. Please retry." },
        502,
        { "Cache-Control": "no-store" }
      );
    }

    const response = jsonResponse(
      {
        sourceImageUrl,
        generatedHtml: sanitizedSvg,
        modelUsed: successfulModel,
        latencyMs: Date.now() - startTime,
      },
      200,
      {
        "Cache-Control": `public, s-maxage=${EDGE_CACHE_TTL_SECONDS}, max-age=0`,
        "X-Cache": "MISS",
      }
    );

    if (cache) {
      context.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return response;
  } catch (err) {
    console.error("Unhandled /api/gemini error:", err.message);
    return jsonResponse({ error: "Failed to process image." }, 500, {
      "Cache-Control": "no-store",
    });
  }
}