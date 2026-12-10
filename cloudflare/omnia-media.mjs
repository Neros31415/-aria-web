// OMNIA multimodal layer — one contract for images, audio, video and 3D.
// Every media kind is routed through the compliant registry by modality.
// Adapters exist only where an OpenAI-compatible wire format is standard;
// the others are declared, validated and report `adapter_not_implemented`
// instead of pretending to work.
import { candidates, resolveSelection } from "./omnia-model-registry.mjs";
import { authorize, settle, providerOf } from "./omnia-budget.mjs";

const MAX_AUDIO_DATA_URL = 8_000_000;
const MEDIA_TIMEOUT_MS = 60_000;
const AUDIO_URL = /^data:audio\/(webm|ogg|mp4|mpeg|wav|x-wav|aac|m4a);base64,[A-Za-z0-9+/=]+$/;

export const MEDIA_KINDS = Object.freeze({
  "image-generation": { mode: "sync", adapter: "openai-images", input: ["prompt", "size?", "n?"] },
  "audio-stt": { mode: "sync", adapter: "openai-transcriptions", input: ["audio (data URL)", "language?"] },
  "audio-tts": { mode: "sync", adapter: "openai-speech", input: ["text", "voice?"] },
  "image-editing": { mode: "sync", adapter: null, input: ["image", "mask?", "prompt"] },
  "video-generation": { mode: "async", adapter: null, input: ["prompt", "image?"] },
  "3d": { mode: "async", adapter: null, input: ["image | images[]"] }
});

export function mediaCapabilities(env) {
  return Object.entries(MEDIA_KINDS).map(([kind, k]) => {
    const models = candidates(env, { modality: kind });
    return { kind, mode: k.mode, adapter: k.adapter ? "implemented" : "not_implemented", models: models.map((m) => m.id), available: !!k.adapter && models.length > 0 };
  });
}

function validate(kind, body) {
  if (kind === "image-generation") {
    if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 2000) return "invalid_prompt";
    if (body.size !== undefined && !/^(256|512|768|1024)x(256|512|768|1024)$/.test(body.size)) return "invalid_size";
    if (body.n !== undefined && !(Number.isInteger(body.n) && body.n >= 1 && body.n <= 4)) return "invalid_n";
  } else if (kind === "audio-stt") {
    if (typeof body.audio !== "string" || body.audio.length > MAX_AUDIO_DATA_URL || !AUDIO_URL.test(body.audio)) return "invalid_audio";
    if (body.language !== undefined && !/^[a-z]{2}$/.test(body.language)) return "invalid_language";
  } else if (kind === "audio-tts") {
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 4000) return "invalid_text";
    if (body.voice !== undefined && (typeof body.voice !== "string" || !/^[\w-]{1,40}$/.test(body.voice))) return "invalid_voice";
  } else if (typeof body.prompt !== "string" && !body.image) return "invalid_input";
  if (body.model !== undefined && (typeof body.model !== "string" || !/^(auto|[a-z0-9][a-z0-9._-]{0,63})$/.test(body.model))) return "invalid_model";
  return null;
}

// V7: requests carry the key: a redirect is never followed (3xx = failure).
const send = (fetchImpl, url, init, signal) => fetchImpl(url, { ...init, redirect: "manual", signal });
const redirected = (res) => res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
const auth = (env, m) => (m.apiKeySecret ? { Authorization: "Bearer " + env[m.apiKeySecret] } : {});

async function runAdapter(kind, env, model, body, fetchImpl, signal) {
  const base = model.endpoint.replace(/\/+$/, "");
  if (kind === "image-generation") {
    const res = await send(fetchImpl, base + "/images/generations", { method: "POST", headers: { "Content-Type": "application/json", ...auth(env, model) }, body: JSON.stringify({ model: model.modelId, prompt: body.prompt, size: body.size || "1024x1024", n: body.n || 1, response_format: "b64_json" }) }, signal);
    if (redirected(res)) return { ok: false, status: "redirect_refused" };
    const data = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, status: res.status };
    const images = (data?.data || []).map((d) => d.b64_json ? "data:image/png;base64," + d.b64_json : null).filter(Boolean);
    return images.length ? { ok: true, result: { images } } : { ok: false, status: "empty_response" };
  }
  if (kind === "audio-stt") {
    const [, mime, b64] = /^data:([^;]+);base64,(.+)$/.exec(body.audio);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mime }), "audio." + (mime.split("/")[1] || "webm"));
    form.append("model", model.modelId);
    if (body.language) form.append("language", body.language);
    const res = await send(fetchImpl, base + "/audio/transcriptions", { method: "POST", headers: auth(env, model), body: form }, signal);
    if (redirected(res)) return { ok: false, status: "redirect_refused" };
    const data = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, status: res.status };
    return typeof data?.text === "string" ? { ok: true, result: { text: data.text } } : { ok: false, status: "empty_response" };
  }
  if (kind === "audio-tts") {
    const res = await send(fetchImpl, base + "/audio/speech", { method: "POST", headers: { "Content-Type": "application/json", ...auth(env, model) }, body: JSON.stringify({ model: model.modelId, input: body.text, voice: body.voice || "default", response_format: "mp3" }) }, signal);
    if (redirected(res)) return { ok: false, status: "redirect_refused" };
    if (!res.ok) return { ok: false, status: res.status };
    const buf = new Uint8Array(await res.arrayBuffer());
    if (!buf.length) return { ok: false, status: "empty_response" };
    let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return { ok: true, result: { audio: "data:audio/mpeg;base64," + btoa(bin) } };
  }
  return { ok: false, status: "adapter_not_implemented" };
}

/** POST /media/{kind}. Returns {status, body}. */
export async function handleMedia(kind, body, env, { fetchImpl = fetch, journal, owner } = {}) {
  const spec = MEDIA_KINDS[kind];
  if (!spec) return { status: 404, body: { error: "unknown_media_kind" } };
  const invalid = validate(kind, body || {});
  if (invalid) return { status: 400, body: { error: invalid } };
  // Pinned when body.model names a model (never replaced); automatic fallback otherwise.
  const sel = resolveSelection(env, { modality: kind, requested: body.model });
  if (sel.error) return { status: sel.error === "requested_model_unknown" ? 404 : 503, body: { error: sel.error, kind, requested: sel.requested, cause: sel.cause, alternatives: sel.alternatives, alternativesActivated: false } };
  const models = sel.models;
  if (!models.length) return { status: 503, body: { error: "no_compliant_model", kind } };
  if (!spec.adapter) return { status: 501, body: { error: "adapter_not_implemented", kind, models: models.map((m) => m.id) } };
  const attempts = [], started = Date.now();
  for (const model of models.slice(0, 3)) {
    try {
      // Budget Guard right before the provider call.
      const gate = await authorize(env, model, { provider: providerOf(model), estimate: { images: kind === "image-generation" ? body.n || 1 : 0, promptTokens: new TextEncoder().encode(String(body.prompt || body.text || "")).length + 16 } });
      if (!gate.ok) { attempts.push({ id: model.id, status: "budget_refused", code: gate.reason }); if (sel.mode === "pinned") break; continue; }
      // V5: every media call is bounded (model.timeoutMs, default 60 s) and aborted at the deadline,
      // body download included; a timed-out call is settled with an unknown cost.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), Number.isFinite(model.timeoutMs) ? model.timeoutMs : MEDIA_TIMEOUT_MS);
      let r;
      try { r = await runAdapter(kind, env, model, body, fetchImpl, ctrl.signal); }
      catch (e) { r = { ok: false, status: e?.name === "AbortError" || ctrl.signal.aborted ? "timeout" : "unreachable" }; }
      finally { clearTimeout(timer); }
      attempts.push({ id: model.id, status: r.ok ? 200 : r.status });
      await settle(env, gate.reservation, { actualUsd: r.ok ? gate.reservation.estimateUsd : null });
      if (r.ok) {
        const rec = { id: crypto.randomUUID(), kind, model: model.id, latencyMs: Date.now() - started, createdAt: Date.now() };
        if (journal) await journal.put(`media:${owner}:${rec.id}`, JSON.stringify({ ...rec, attempts }), { expirationTtl: 30 * 86400, metadata: { kind, model: model.id } });
        return { status: 200, body: { ...rec, ...r.result } };
      }
      if (typeof r.status === "number" && r.status < 500 && r.status !== 429) return { status: 502, body: { error: "provider_error", status: r.status, attempts } };
    } catch { attempts.push({ id: model.id, status: "unreachable" }); }
  }
  if (sel.mode === "pinned") return { status: attempts.some((a) => a.status === "budget_refused") ? 402 : 502, body: { error: "requested_model_failed", requested: sel.requested, cause: attempts.at(-1)?.code || attempts.at(-1)?.status || null, alternativesActivated: false, attempts } };
  return { status: attempts.length && attempts.every((a) => a.status === "budget_refused") ? 402 : 502, body: { error: "compliant_models_unavailable", attempts } };
}
