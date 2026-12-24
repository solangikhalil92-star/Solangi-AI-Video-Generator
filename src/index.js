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
  const details = [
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
        mode: "text",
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

async function status(request, env) {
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
    if (url.pathname === "/api/generate" && request.method === "POST") {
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
