import { completeAcross, describeProvider } from "./omnia-provider.mjs";

// OMNIA — central model registry and compliance router.
//
// Every model call in the platform goes through this module. A model is only
// routable when ALL of the following hold:
//   1. its classification is one of COMPLIANT_CLASSIFICATIONS;
//   2. a human recorded verification.status === "verified" (with a date);
//   3. it is enabled;
//   4. its endpoint is HTTPS (or http://localhost for local inference in dev);
//   5. its API key secret name follows OMNIA_PROVIDER_KEY_* and exists in env
//      (or it explicitly declares apiKeySecret: null for keyless local servers);
//   6. it declares the requested modality.
// There is no implicit fallback to any other model. If nothing compliant is
// available, the capability is reported unavailable.
//
// The registry itself is non-secret configuration (Worker var
// OMNIA_MODEL_REGISTRY, JSON). Secrets are referenced by name only.

export const COMPLIANT_CLASSIFICATIONS = Object.freeze(["abliterated", "uncensored", "heretic", "low-refusal-derivative"]);
export const MODALITIES = Object.freeze(["text", "vision", "image-generation", "image-editing", "video-generation", "audio-stt", "audio-tts", "embeddings", "3d"]);
const KEY_NAME = /^OMNIA_PROVIDER_KEY_[A-Z0-9_]{1,40}$/;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function validEndpoint(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch { return false; }
}

/** Parse the registry. Never throws: malformed input yields an empty registry plus errors. */
export function loadRegistry(env) {
  const errors = [];
  let raw = env?.OMNIA_MODEL_REGISTRY;
  if (!raw) return { models: [], defaults: {}, errors: ["registry_not_configured"] };
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return { models: [], defaults: {}, errors: ["registry_invalid_json"] }; }
  }
  const list = Array.isArray(raw?.models) ? raw.models.slice(0, 100) : [];
  const seen = new Set();
  const models = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || !ID.test(entry.id || "") || seen.has(entry.id)) {
      errors.push("invalid_entry");
      continue;
    }
    seen.add(entry.id);
    models.push(entry);
  }
  const defaults = raw?.defaults && typeof raw.defaults === "object" ? raw.defaults : {};
  return { models, defaults, errors };
}

/** Returns the list of reasons a model is not routable (empty = compliant & routable). */
export function complianceIssues(model, env, modality = "text") {
  const issues = [];
  if (!COMPLIANT_CLASSIFICATIONS.includes(model.classification)) issues.push("classification_not_compliant");
  const v = model.verification || {};
  if (v.status !== "verified") issues.push("not_verified");
  if (v.status === "verified" && !/^\d{4}-\d{2}-\d{2}$/.test(v.verifiedAt || "")) issues.push("verification_date_missing");
  if (model.enabled === false) issues.push("disabled");
  if (typeof model.modelId !== "string" || !model.modelId.trim()) issues.push("model_identifier_missing");
  if (!validEndpoint(model.endpoint)) issues.push("endpoint_invalid");
  if (model.apiKeySecret !== null) {
    if (!KEY_NAME.test(model.apiKeySecret || "")) issues.push("api_key_secret_name_invalid");
    else if (!env?.[model.apiKeySecret]) issues.push("api_key_secret_missing");
  }
  if (!Array.isArray(model.modalities) || !model.modalities.includes(modality)) issues.push("modality_unsupported");
  if (model.timeoutMs !== undefined && !(Number.isFinite(model.timeoutMs) && model.timeoutMs >= 1000 && model.timeoutMs <= 180_000)) issues.push("timeout_invalid");
  if (model.pricing !== undefined && model.pricing !== null && !(Number.isFinite(model.pricing.inputUsdPerM) && Number.isFinite(model.pricing.outputUsdPerM) && model.pricing.inputUsdPerM >= 0 && model.pricing.outputUsdPerM >= 0)) issues.push("pricing_invalid");
  return issues;
}

/** Public, secret-free description of the registry for the HUD / model manager. */
export function describeRegistry(env) {
  const { models, defaults, errors } = loadRegistry(env);
  return {
    policy: { allowedClassifications: COMPLIANT_CLASSIFICATIONS, silentFallback: false },
    defaults,
    errors,
    models: models.map((m) => {
      const issues = complianceIssues(m, env, "text");
      return {
        id: m.id,
        name: String(m.name || m.id).slice(0, 80),
        modelId: String(m.modelId || "").slice(0, 160),
        baseModel: m.baseModel ?? null,
        method: m.method ?? null,
        source: m.source ?? null,
        provider: m.provider ?? null,
        classification: m.classification ?? null,
        modalities: Array.isArray(m.modalities) ? m.modalities.filter((x) => MODALITIES.includes(x)) : [],
        toolCalling: m.toolCalling === true,
        contextWindow: Number.isFinite(m.contextWindow) ? m.contextWindow : null,
        license: m.license ?? null,
        pricing: m.pricing ?? null,
        verification: { status: m.verification?.status || "unverified", verifiedAt: m.verification?.verifiedAt || null },
        enabled: m.enabled !== false,
        transport: describeProvider(m),
        routable: issues.length === 0,
        issues
      };
    })
  };
}

/** Ordered list of compliant candidates for a modality, requested model first. */
export function candidates(env, { modality = "text", requested } = {}) {
  const { models, defaults } = loadRegistry(env);
  const ok = models.filter((m) => complianceIssues(m, env, modality).length === 0);
  const rank = (m) => (m.id === requested ? -2 : m.id === defaults[modality] ? -1 : Number.isFinite(m.priority) ? m.priority : 100);
  return ok.sort((a, b) => rank(a) - rank(b));
}

/**
 * Call an OpenAI-compatible /chat/completions endpoint through the registry.
 * Falls back ONLY to other compliant candidates, and only on transport/5xx/429 errors.
 * Returns { ok, text, model, attempts } or { ok:false, error, attempts }.
 */
export async function chatThroughRegistry(env, { messages, requested, maxTokens = 900, temperature = 0.7, fetchImpl = fetch }) {
  const list = candidates(env, { modality: "text", requested });
  if (!list.length) return { ok: false, error: "no_compliant_model", attempts: [] };
  const r = await completeAcross(env, list, { messages, maxTokens, temperature }, { fetchImpl });
  if (!r.ok) return { ok: false, error: r.error, status: undefined, cause: r.lastError || r.message || null, attempts: r.attempts };
  const text = r.parsed.content;
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "compliant_models_unavailable", cause: "empty_response", attempts: r.attempts };
  const m = r.model;
  return {
    ok: true, text,
    model: { id: m.id, name: m.name || m.id, modelId: m.modelId, provider: m.provider || null, classification: m.classification },
    usage: r.parsed.usage ? { input: r.parsed.usage.input, output: r.parsed.usage.output, cached: r.parsed.usage.cached, costUsd: r.parsed.costUsd } : { input: null, output: null },
    traceId: r.traceId || null,
    attempts: r.attempts
  };
}

function sameModel(reported, requested) {
  const norm = (s) => s.toLowerCase().replace(/^.*\//, "").replace(/[:@].*$/, "");
  return norm(reported) === norm(requested) || reported.toLowerCase().includes(norm(requested));
}

/** Tolerant parse of the structured turn many open-weight models emit as text. */
export function parseTurn(text, allowedActions, allowedScenes) {
  const fallback = { reply: text.trim(), action: "none", scene: "none" };
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return fallback;
  try {
    const turn = JSON.parse(match[0]);
    if (typeof turn?.reply !== "string" || !turn.reply.trim()) return fallback;
    const action = turn.action ?? "none";
    const scene = turn.scene ?? "none";
    // A structured turn that names an unknown action/scene is rejected, never coerced.
    if (!allowedActions.has(action) || !allowedScenes.has(scene)) return null;
    return { reply: turn.reply.trim(), action, scene };
  } catch { return fallback; }
}
