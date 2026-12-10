import { completeAcross, describeProvider, keyEndpointIssue } from "./omnia-provider.mjs";
import { policyIssues, accessOf, ACCESS_CLASSES, bindProvider, providerOf } from "./omnia-budget.mjs";
export { providerOf };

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
//   6. it declares the requested modality;
//   7. its access class passes the Budget Guard policy (FREE_PERMANENT / LOCAL by
//      default; PAID, FREE_TRIAL and UNKNOWN refused — see omnia-budget.mjs);
//   8. its provider (if declared in `providers`) is enabled.
// There is no implicit fallback to any other model. If nothing compliant is
// available, the capability is reported unavailable.
//
// The registry itself is non-secret configuration (Worker var
// OMNIA_MODEL_REGISTRY, JSON: { defaults, providers[], models[] }). Secrets are
// referenced by name only. Adding a provider or a model is a configuration
// change: the core never needs editing.
//
// Selection: a model id sent by the user PINS that model (no automatic
// replacement, explicit error + non-activated alternatives). Automatic fallback
// only happens when no model, or "auto", was requested.

// Classification taxonomy (never inferred: an unknown value is reported, not guessed).
//   abliterated  refusal direction removed from the weights (incl. Heretic-style ablation tools)
//   heretic      produced with the Heretic decensoring tool
//   uncensored   fine-tuned / trained without systematic refusals
//   low-refusal-derivative  legacy value kept for existing registries
//   standard     regular aligned model            → never routable
//   jailbroken   prompt-level bypass only         → never routable
export const CLASSIFICATIONS = Object.freeze(["abliterated", "heretic", "uncensored", "low-refusal-derivative", "standard", "jailbroken"]);
export const COMPLIANT_CLASSIFICATIONS = Object.freeze(["abliterated", "uncensored", "heretic", "low-refusal-derivative"]);
export const PROVIDER_ADAPTERS = Object.freeze(["openai-compatible", "openrouter"]);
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

/** Validate one provider declaration. Returns { provider } or { error }. */
export function validateProvider(def) {
  if (!def || typeof def !== "object" || !ID.test(def.id || "")) return { error: "invalid_provider" };
  const adapter = def.adapter || "openai-compatible";
  if (!PROVIDER_ADAPTERS.includes(adapter)) return { error: "provider_adapter_unknown:" + def.id };
  if (def.endpoint !== undefined && !validEndpoint(def.endpoint)) return { error: "provider_endpoint_invalid:" + def.id };
  if (def.apiKeySecret !== undefined && def.apiKeySecret !== null && !KEY_NAME.test(def.apiKeySecret)) return { error: "provider_key_name_invalid:" + def.id };
  const limits = {};
  for (const k of ["requestsPerDay", "requestsPerMinute"]) if (Number.isInteger(def.limits?.[k]) && def.limits[k] > 0) limits[k] = def.limits[k];
  return {
    provider: {
      id: def.id, name: String(def.name || def.id).slice(0, 80), adapter,
      endpoint: def.endpoint, apiKeySecret: def.apiKeySecret === undefined ? undefined : def.apiKeySecret,
      access: ACCESS_CLASSES.includes(def.access) ? def.access : "UNKNOWN",
      enabled: def.enabled !== false, autoTopup: def.autoTopup === true,
      limits, terms: typeof def.terms === "string" ? def.terms.slice(0, 300) : null,
      restrictions: Array.isArray(def.restrictions) ? def.restrictions.map(String).slice(0, 10) : [],
      verification: { status: def.verification?.status || "unverified", verifiedAt: def.verification?.verifiedAt || null, note: def.verification?.note ?? null }
    }
  };
}

/** Parse the registry. Never throws: malformed input yields an empty registry plus errors. */
export function loadRegistry(env) {
  const errors = [];
  let raw = env?.OMNIA_MODEL_REGISTRY;
  if (!raw) return { models: [], providers: [], defaults: {}, errors: ["registry_not_configured"] };
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return { models: [], providers: [], defaults: {}, errors: ["registry_invalid_json"] }; }
  }
  const providers = new Map();
  for (const def of Array.isArray(raw?.providers) ? raw.providers.slice(0, 30) : []) {
    const r = validateProvider(def);
    if (r.error) { errors.push(r.error); continue; }
    if (providers.has(r.provider.id)) { errors.push("duplicate_provider:" + r.provider.id); continue; }
    providers.set(r.provider.id, r.provider);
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
    const provider = typeof entry.provider === "string" ? providers.get(entry.provider) : null;
    // Provider-level transport defaults; the model's own fields always win.
    const model = provider
      ? { ...entry, endpoint: entry.endpoint ?? provider.endpoint, apiKeySecret: entry.apiKeySecret !== undefined ? entry.apiKeySecret : provider.apiKeySecret, adapter: entry.adapter ?? provider.adapter }
      : { ...entry };
    if (provider) bindProvider(model, provider);
    models.push(model);
  }
  const defaults = raw?.defaults && typeof raw.defaults === "object" ? raw.defaults : {};
  return { models, providers: [...providers.values()], defaults, errors };
}

/** Returns the list of reasons a model is not routable (empty = compliant & routable). */
export function complianceIssues(model, env, modality = "text") {
  const issues = [];
  if (!CLASSIFICATIONS.includes(model.classification)) issues.push("classification_unknown");
  else if (!COMPLIANT_CLASSIFICATIONS.includes(model.classification)) issues.push("classification_not_compliant");
  const provider = providerOf(model);
  if (provider && provider.enabled === false) issues.push("provider_disabled");
  const v = model.verification || {};
  if (v.status !== "verified") issues.push("not_verified");
  if (v.status === "verified" && !/^\d{4}-\d{2}-\d{2}$/.test(v.verifiedAt || "")) issues.push("verification_date_missing");
  if (model.enabled === false) issues.push("disabled");
  if (typeof model.modelId !== "string" || !model.modelId.trim()) issues.push("model_identifier_missing");
  if (!validEndpoint(model.endpoint)) issues.push("endpoint_invalid");
  if (model.apiKeySecret !== null) {
    if (!KEY_NAME.test(model.apiKeySecret || "")) issues.push("api_key_secret_name_invalid");
    else if (!env?.[model.apiKeySecret]) issues.push("api_key_secret_missing");
    // V7: a provider's key may only be sent to that provider's origin.
    const declared = env?.OMNIA_MODEL_REGISTRY ? loadRegistry(env).providers : [];
    const keyIssue = keyEndpointIssue(model, provider ? [provider, ...declared] : declared);
    if (keyIssue) issues.push(keyIssue);
  }
  if (!Array.isArray(model.modalities) || !model.modalities.includes(modality)) issues.push("modality_unsupported");
  if (model.timeoutMs !== undefined && !(Number.isFinite(model.timeoutMs) && model.timeoutMs >= 100 && model.timeoutMs <= 180_000)) issues.push("timeout_invalid");
  if (model.pricing !== undefined && model.pricing !== null && !(Number.isFinite(model.pricing.inputUsdPerM) && Number.isFinite(model.pricing.outputUsdPerM) && model.pricing.inputUsdPerM >= 0 && model.pricing.outputUsdPerM >= 0)) issues.push("pricing_invalid");
  issues.push(...policyIssues(model, env, provider));
  return issues;
}

/** Public, secret-free description of the registry for the HUD / model manager. */
export function describeRegistry(env) {
  const { models, defaults, errors } = loadRegistry(env);
  return {
    policy: { allowedClassifications: COMPLIANT_CLASSIFICATIONS, silentFallback: false, pinnedModelFallback: false, allowedAccessByDefault: ["FREE_PERMANENT", "LOCAL"] },
    defaults,
    errors,
    models: models.map((m) => describeModel(m, env))
  };
}

/** Public, secret-free description of one model (GET /api/v1/models/:id). */
export function describeModel(m, env) {
  // `issues`/`routable` describe chat (text) routability, as before; per-modality routability is listed separately.
  const issues = complianceIssues(m, env, "text");
  const routableFor = Object.fromEntries((Array.isArray(m.modalities) ? m.modalities.filter((x) => MODALITIES.includes(x)) : []).map((x) => [x, complianceIssues(m, env, x).length === 0]));
  const provider = providerOf(m);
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
        access: accessOf(m, provider),
        architecture: typeof m.architecture === "string" ? m.architecture.slice(0, 80) : null,
        capabilities: {
          streaming: m.streaming !== false,
          toolCalling: m.toolCalling === true,
          vision: Array.isArray(m.modalities) && m.modalities.includes("vision"),
          structuredOutput: m.structuredOutput === true
        },
        limits: m.limits && typeof m.limits === "object" ? m.limits : provider?.limits || null,
        restrictions: Array.isArray(m.restrictions) ? m.restrictions.map(String).slice(0, 10) : [],
        availability: typeof m.availability === "string" ? m.availability : "unverified",
        lastVerifiedAt: m.lastVerifiedAt || m.verification?.verifiedAt || null,
        verification: { status: m.verification?.status || "unverified", verifiedAt: m.verification?.verifiedAt || null },
        enabled: m.enabled !== false,
        transport: describeProvider(m),
        routable: issues.length === 0,
        routableFor,
        issues
  };
}

/**
 * Resolve the model selection for a request.
 *   requested empty / "auto"  → { mode:"auto", models: ordered compliant candidates } (fallback allowed)
 *   requested id              → { mode:"pinned", models:[that model] } or an explicit error with the
 *                               cause and non-activated alternatives. Never replaced by another model.
 */
export function resolveSelection(env, { modality = "text", requested, filter } = {}) {
  const auto = requested === undefined || requested === null || requested === "" || requested === "auto";
  const pool = (list) => (filter ? list.filter(filter) : list);
  if (auto) return { mode: "auto", requested: null, models: pool(candidates(env, { modality })) };
  const { models } = loadRegistry(env);
  const entry = models.find((m) => m.id === requested);
  const alternatives = () => pool(candidates(env, { modality })).filter((m) => m.id !== requested).slice(0, 3).map((m) => m.id);
  if (!entry) return { mode: "pinned", requested, models: [], error: "requested_model_unknown", cause: ["not_in_registry"], alternatives: alternatives(), alternativesActivated: false };
  const issues = complianceIssues(entry, env, modality);
  if (!issues.length && filter && !filter(entry)) issues.push(modality === "text" ? "capability_missing" : "modality_unsupported");
  if (issues.length) return { mode: "pinned", requested, models: [], error: "requested_model_unavailable", cause: issues, alternatives: alternatives(), alternativesActivated: false };
  return { mode: "pinned", requested, models: [entry] };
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
  const sel = resolveSelection(env, { modality: "text", requested });
  if (sel.error) return { ok: false, error: sel.error, requested: sel.requested, cause: sel.cause, alternatives: sel.alternatives, alternativesActivated: false, attempts: [] };
  const list = sel.models;
  if (!list.length) return { ok: false, error: "no_compliant_model", attempts: [] };
  const r = await completeAcross(env, list, { messages, maxTokens, temperature }, { fetchImpl });
  if (!r.ok) return { ok: false, error: sel.mode === "pinned" ? "requested_model_failed" : r.error, requested: sel.requested, status: undefined, cause: r.lastError || null, attempts: r.attempts };
  const text = r.parsed.content;
  if (typeof text !== "string" || !text.trim()) return { ok: false, error: "compliant_models_unavailable", cause: "empty_response", attempts: r.attempts };
  const m = r.model;
  return {
    ok: true, text,
    model: { id: m.id, name: m.name || m.id, modelId: m.modelId, provider: m.provider || null, classification: m.classification },
    usage: r.parsed.usage ? { input: r.parsed.usage.input, output: r.parsed.usage.output, cached: r.parsed.usage.cached, costUsd: r.parsed.costUsd } : { input: null, output: null },
    selection: sel.mode,
    fallbackFrom: m.id !== list[0].id ? list[0].id : null,
    traceId: r.traceId || null,
    attempts: r.attempts
  };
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
