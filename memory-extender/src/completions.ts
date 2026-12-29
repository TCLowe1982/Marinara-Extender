import Fastify, { FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { localUrl, localEnabled, localModel, externalUpstream, externalModel } from "./llm-config.js";
import { getCachedAuth } from "./auth-cache.js";


// ── OpenAI-compatible inference proxy ─────────────────────────────────────────
// THIS IS THE REWRITE ASSISTANT RELAY, AND IT STAYS. Not to be confused with
// the Engine-facing inference proxy (proxy.ts), which was retired with the hq7
// epic on 2026-08-30 — superseded by the capability package for injection and
// the poller for capture. That one routed the user's OWN chat generations and
// carried their provider credentials; this one deliberately picks the model and
// key for its caller and never sat in the chat path.
// POST /v1/chat/completions — lets any OpenAI-compatible client (e.g. the
// Rewrite Assistant) route generation through this one sidecar instead of
// running a second local model. Local model first (honouring a per-request
// model override, else the configured default); external API as the fallback —
// the same connection config memory analysis already uses, so a light install
// runs ONE model server for everything.
//
// Deliberately OUTSIDE /api/ so it is exempt from the CSRF guard (a generic
// OpenAI client can't carry the x-me-csrf token). CORS still ensures only
// loopback origins can READ responses, and the server binds 127.0.0.1, so the
// only residual risk is a local page spending compute — not data exfiltration.
const handleChatCompletions = async (req: FastifyRequest, reply: FastifyReply) => {
  const body = (req.body ?? {}) as {
    model?: string;
    messages?: Array<{ role: string; content: string }>;
    temperature?: number;
    max_tokens?: number;
  };
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return reply.code(400).send({ error: { message: "messages[] is required", type: "invalid_request_error" } });
  }
  const base = {
    messages: body.messages,
    temperature: typeof body.temperature === "number" ? body.temperature : 0.7,
    stream: false as const,
    ...(typeof body.max_tokens === "number" ? { max_tokens: body.max_tokens } : {}),
  };

  // 1) Local model — honour a per-request model name, else the configured default.
  if (localEnabled()) {
    try {
      const res = await fetch(`${localUrl()}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...base, model: body.model || localModel() }),
        signal: AbortSignal.timeout(120_000),
      });
      if (res.ok) return reply.code(200).send(await res.json());
    } catch {
      /* fall through to the external fallback */
    }
  }

  // 2) External fallback — uses the configured fallback model (a local model
  //    name wouldn't exist upstream), same path memory analysis falls back to.
  const auth = getCachedAuth();
  if (!auth) {
    return reply.code(502).send({
      error: {
        message:
          "Local model unavailable and no external API key set. Run a local model (MARINARA_EXTENDER_LOCAL_URL/LOCAL_MODEL) or set MARINARA_EXTENDER_API_KEY.",
        type: "upstream_unavailable",
      },
    });
  }
  try {
    const res = await fetch(`${externalUpstream()}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: auth },
      body: JSON.stringify({ ...base, model: externalModel() }),
    });
    return reply.code(res.status).send(await res.json());
  } catch (e) {
    return reply.code(502).send({ error: { message: `Inference proxy failed: ${String(e)}`, type: "upstream_error" } });
  }
};

export const registerCompletionsRoutes = (app: FastifyInstance): void => {
    app.post("/v1/chat/completions", handleChatCompletions);
    app.post("/chat/completions", handleChatCompletions); // alias when the URL is set without the /v1 suffix

}