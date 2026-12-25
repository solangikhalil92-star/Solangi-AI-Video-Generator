const AGNES_BASE = "https://apihub.agnes-ai.com";
const MODEL = "agnes-video-2.5-flash";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Content-Type"
    }
  });
}

async function agnesRequest(path, init, apiKey) {
  const response = await fetch(AGNES_BASE + path, {
    ...init,
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      ...(init?.headers || {})
    }
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { message: raw.slice(0, 500) }; }
  if (!response.ok) {
    const message = data?.message || data?.error?.message || data?.error || `Agnes API returned HTTP ${response.status}`;
    throw new Error(String(message).slice(0, 400));
  }
  return data;
}

function numberInRange(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

async function generate(request, env) {
  if (!env.AGNES_API_KEY) {
    return json({ error: "AGNES_API_KEY is not configured in this Worker." }, 503);
  }

  let input;
  try { input = await request.json(); }
  catch { return json({ error: "Request body must be valid JSON." }, 400); }

  const prompt = String(input.prompt || "").trim();
  if (!prompt) return json({ error: "Please enter a video prompt." }, 400);
  if (prompt.length > 3000) return json({ error: "Prompt must be 3000 characters or fewer." }, 400);

  const seconds = numberInRange(input.duration, 5, 4, 12);
  const allowedRatios = new Set(["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]);
  const aspectRatio = allowedRatios.has(input.aspectRatio) ? input.aspectRatio : "16:9";
  const imageData = typeof input.image === "string" ? input.image.trim() : "";
  const imageMode = input.mode === "image" && Boolean(imageData);
  if (imageMode && (!/^data:image\\/(png|jpeg|webp);base64,/i.test(imageData) || imageData.length > 11 * 1024 * 1024)) {
    return json({ error: "Starting image must be a PNG, JPEG or WebP data image under 8 MB." }, 400);\n  }\n\n  const details = [
    input.style ? `Visual style: ${String(input.style).slice(0, 120)}.` : "",
    input.cameraMotion ? `Camera movement: ${String(input.cameraMotion).slice(0, 120)}.` : "",
    String(input.audio || "").toLowerCase().includes("no audio") ? "Do not add audio." : input.audio && input.audio !== "Auto" ? `Include ${String(input.audio).slice(0, 80)} where supported.` : "Include suitable synchronized audio where supported."
  ].filter(Boolean).join(" ");
  const finalPrompt = details ? `${prompt}\n\n${details}` : prompt;

  try {
    const result = await agnesRequest("/v1/videos", {
      method: "POST",
      body: JSON.stringify({
        model: MODEL,
        prompt: finalPrompt,
        mode: imageMode ? "keyframe" : "text",
        ...(imageMode ? { first_frame: imageData } : {}),
        seconds: String(seconds),
        size: "720P",
        aspect_ratio: aspectRatio,
        n: 1
      })
    }, env.AGNES_API_KEY);

    const videoId = result.video_id || result.id || result.data?.video_id || result.data?.id;
    if (!videoId) {
      return json({ error: "Agnes did not return a video ID.", details: result }, 502);
    }
    return json({
      video_id: videoId,
      model: MODEL,
      status: result.status || "processing",
      message: "Video generation started."
    }, 202);
  } catch (error) {
    return json({ error: error.message || "Video generation request failed." }, 502);
  }
}


async function assistPrompt(request, env) {
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({ error: "Cloudflare Workers AI binding is not configured. Check the AI binding in wrangler.toml and Cloudflare deployment." }, 503);
  }
  let input;
  try { input = await request.json(); }
  catch { return json({ error: "Request body must be valid JSON." }, 400); }
  const prompt = String(input.prompt || "").trim();
  if (!prompt) return json({ error: "Enter a short idea first." }, 400);
  if (prompt.length > 1800) return json({ error: "Idea must be 1800 characters or fewer." }, 400);
  const style = String(input.style || "Cinematic").slice(0, 80);
  const ratio = String(input.aspectRatio || "16:9").slice(0, 10);
  const camera = String(input.cameraMotion || "Auto").slice(0, 80);
  try {
    const result = await env.AI.run("@cf/meta/llama-3.1-8b-instruct-fast", {
      messages: [
        { role: "system", content: "You are a professional text-to-video prompt writer. Rewrite the user's idea as one detailed, production-ready video prompt in English. Include subject, action, setting, lighting, composition, camera movement, visual style and mood. Keep it concise, coherent, safe, and under 180 words. Do not add headings, markdown, explanations, or claims that a video has been rendered." },
        { role: "user", content: `Idea: ${prompt}\nVisual style: ${style}\nAspect ratio: ${ratio}\nCamera: ${camera}\nReturn only the improved video prompt.` }
      ],
      max_tokens: 280,
      temperature: 0.7
    });
    const text = typeof result === "string" ? result : (result.response || result.result || "");
    if (!text || !String(text).trim()) return json({ error: "Cloudflare AI returned an empty response. Please try again." }, 502);
    return json({ prompt: String(text).trim(), provider: "Cloudflare Workers AI", model: "@cf/meta/llama-3.1-8b-instruct-fast" });
  } catch (error) {
    return json({ error: error.message || "Cloudflare free AI prompt helper failed." }, 502);
  }
}
\nasync function status(request, env) {
  if (!env.AGNES_API_KEY) {
    return json({ error: "AGNES_API_KEY is not configured in this Worker." }, 503);
  }
  const url = new URL(request.url);
  const videoId = url.searchParams.get("video_id");
  if (!videoId) return json({ error: "video_id is required." }, 400);
  if (videoId.length > 200) return json({ error: "Invalid video_id." }, 400);

  try {
    const query = new URLSearchParams({ video_id: videoId, model_name: MODEL });
    const result = await agnesRequest(`/agnesapi?${query.toString()}`, { method: "GET" }, env.AGNES_API_KEY);
    const payload = result.data || result;
    const videoUrl = payload.url || payload.video_url || result.url || result.video_url || null;
    const state = String(payload.status || result.status || "processing").toLowerCase();
    return json({
      video_id: videoId,
      status: state,
      videoUrl,
      message: payload.message || result.message || null
    });
  } catch (error) {
    return json({ error: error.message || "Could not check video status." }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "86400"
      }});
    }
    if (url.pathname === "/api/assist" && request.method === "POST") {\n      return assistPrompt(request, env);\n    }\n    if (url.pathname === "/api/generate" && request.method === "POST") {
      return generate(request, env);
    }
    if (url.pathname === "/api/status" && request.method === "GET") {
      return status(request, env);
    }
    if (url.pathname.startsWith("/api/")) {
      return json({ error: "API route not found." }, 404);
    }
    return env.ASSETS.fetch(request);
  }
};
