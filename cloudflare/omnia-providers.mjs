// OMNIA Provider Manager — one interface over every inference provider.
//
//   registerAdapter / registerProvider · discoverModels · getCapabilities · getPricing
//   getAvailability · validateIdentity · executeRequest · executeStream · executeToolCall
//
// Providers are declared in the registry (OMNIA_MODEL_REGISTRY.providers); adapters
// declare precisely what they support and are never asked for more. Every call goes
// through the existing hardened transport (omnia-provider.mjs: retries, timeouts,
// identity, SSE) and therefore through the Budget Guard.
//
// Simulation: with OMNIA_SIMULATION=true and no key configured, calls are answered
// by a local simulator. Nothing is sent to the network, every simulated response is
// labelled, and status never reports a real connection.
import { loadRegistry, validateProvider, PROVIDER_ADAPTERS, providerOf, complianceIssues } from "./omnia-model-registry.mjs";
import { identityMatches, completeAcross, requestModel, buildBody } from "./omnia-provider.mjs";
import { accessOf } from "./omnia-budget.mjs";

const ADAPTERS = new Map();

/** Declare an adapter's real capabilities. Unknown capabilities default to false. */
export function registerAdapter(name, def) {
  if (!/^[a-z0-9-]{2,40}$/.test(name)) throw new Error("invalid_adapter_name");
  const caps = def.capabilities || {};
  ADAPTERS.set(name, {
    name,
    defaultEndpoint: def.defaultEndpoint || null,
    identityField: def.identityField || "model",
    capabilities: Object.freeze({
      chat: caps.chat === true, stream: caps.stream === true, tools: caps.tools === true,
      structuredOutput: caps.structuredOutput === true, discovery: caps.discovery === true,
      credits: caps.credits === true, images: caps.images === true, video: caps.video === true
    }),
    discoveryPath: def.discoveryPath || "/models",
    creditsPath: def.creditsPath || null,
    parseDiscovery: def.parseDiscovery || ((data) => (Array.isArray(data?.data) ? data.data : []).map(normalizeDiscovered)),
    parseCredits: def.parseCredits || null
  });
}

const perM = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? +(n * 1e6).toFixed(6) : null; };
function normalizeDiscovered(m) {
  if (!m || typeof m.id !== "string") return null;
  const p = m.pricing || {};
  const input = p.prompt !== undefined ? perM(p.prompt) : Number.isFinite(m.input_price_per_m) ? m.input_price_per_m : null;
  const output = p.completion !== undefined ? perM(p.completion) : Number.isFinite(m.output_price_per_m) ? m.output_price_per_m : null;
  return {
    id: m.id.slice(0, 160),
    name: typeof m.name === "string" ? m.name.slice(0, 120) : null,
    contextLength: Number.isFinite(m.context_length) ? m.context_length : null,
    pricing: input === null && output === null ? null : { inputUsdPerM: input, outputUsdPerM: output },
    supportsTools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes("tools") : typeof m.supports_tools === "boolean" ? m.supports_tools : null,
    supportsStructuredOutput: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes("response_format") || m.supported_parameters.includes("structured_outputs") : null,
    available: typeof m.available === "boolean" ? m.available : null
  };
}

registerAdapter("openai-compatible", {
  capabilities: { chat: true, stream: true, tools: true, discovery: true }
});
// OpenRouter: OpenAI-compatible wire format; /models is public; GET /key exposes the
// key's limit, usage and free-tier status (read-only, never buys credits).
registerAdapter("openrouter", {
  defaultEndpoint: "https://openrouter.ai/api/v1",
  capabilities: { chat: true, stream: true, tools: true, structuredOutput: true, discovery: true, credits: true },
  creditsPath: "/key",
  parseCredits: (data) => {
    const d = data?.data || {};
    const n = (v) => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);
    return { limitUsd: n(d.limit), usageUsd: n(d.usage), limitRemainingUsd: n(d.limit_remaining), isFreeTier: typeof d.is_free_tier === "boolean" ? d.is_free_tier : null };
  }
});
for (const name of PROVIDER_ADAPTERS) if (!ADAPTERS.has(name)) throw new Error("adapter_missing:" + name);

export const adapterOf = (provider) => ADAPTERS.get(provider?.adapter || "openai-compatible") || null;

/** Validate a provider declaration (same rules as the registry loader). */
export function registerProvider(def) {
  const r = validateProvider(def);
  if (r.error) throw new Error(r.error);
  if (!r.provider.endpoint) r.provider.endpoint = adapterOf(r.provider)?.defaultEndpoint || undefined;
  return r.provider;
}

export function listProviders(env) {
  const { providers, models } = loadRegistry(env);
  return providers.map((p) => ({ provider: p, models: models.filter((m) => providerOf(m)?.id === p.id) }));
}

export function getCapabilities(provider) {
  const a = adapterOf(provider);
  return a ? { ...a.capabilities } : null;
}

export function getPricing(model) {
  const provider = providerOf(model);
  return { access: accessOf(model, provider), pricing: model.pricing ?? null, source: "registry", checkedAt: model.pricing?.checkedAt || model.lastVerifiedAt || null };
}

export function validateIdentity(reported, model) {
  const issue = identityMatches(reported, model);
  return { ok: issue === null, issue };
}

const keyOf = (env, p) => (p?.apiKeySecret ? env?.[p.apiKeySecret] || null : null);
const base = (p) => String(p.endpoint || adapterOf(p)?.defaultEndpoint || "").replace(/\/+$/, "");

/** GET {endpoint}/models — metadata only (no inference, no cost). */
export async function discoverModels(provider, env, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const a = adapterOf(provider);
  if (!a?.capabilities.discovery) return { ok: false, error: "discovery_unsupported" };
  const key = keyOf(env, provider);
  try {
    const res = await fetchImpl(base(provider) + a.discoveryPath, { headers: key ? { Authorization: "Bearer " + key } : {}, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return { ok: false, error: "redirect_refused" };
    if (!res.ok) return { ok: false, error: "http_" + res.status };
    const data = await res.json().catch(() => null);
    if (!data) return { ok: false, error: "invalid_json" };
    return { ok: true, models: a.parseDiscovery(data).filter(Boolean) };
  } catch (e) { return { ok: false, error: e.name === "TimeoutError" || e.name === "AbortError" ? "timeout" : "unreachable" }; }
}

/** Compare discovered prices with the registry (tariff-change detection). */
export function comparePricing(registryModels, discovered) {
  const byId = new Map(discovered.map((d) => [d.id, d]));
  const out = [];
  for (const m of registryModels) {
    const d = byId.get(m.modelId);
    if (!d) { out.push({ id: m.id, modelId: m.modelId, status: "not_listed" }); continue; }
    if (!d.pricing) { out.push({ id: m.id, modelId: m.modelId, status: "price_not_exposed" }); continue; }
    const reg = m.pricing || {};
    const same = d.pricing.inputUsdPerM === reg.inputUsdPerM && d.pricing.outputUsdPerM === reg.outputUsdPerM;
    out.push({ id: m.id, modelId: m.modelId, status: same ? "match" : "pricing_changed", registry: { inputUsdPerM: reg.inputUsdPerM ?? null, outputUsdPerM: reg.outputUsdPerM ?? null }, provider: d.pricing });
  }
  return out;
}

/**
 * Availability without inference. live=false: configuration only. live=true: also
 * discovery (+ credits endpoint when the adapter exposes one). Never reports a
 * real connection in simulation.
 */
export async function getAvailability(provider, env, { fetchImpl = fetch, live = false, models = [] } = {}) {
  const a = adapterOf(provider);
  const keyConfigured = provider.apiKeySecret === null ? true : !!keyOf(env, provider);
  const simulation = env?.OMNIA_SIMULATION === "true" && !keyOf(env, provider) && provider.apiKeySecret !== null;
  const out = {
    id: provider.id, enabled: provider.enabled, access: provider.access, keyConfigured,
    connection: simulation ? "simulated" : !provider.enabled ? "disabled" : keyConfigured ? "configured_not_tested" : "not_configured",
    routableModels: models.filter((m) => complianceIssues(m, env, Array.isArray(m.modalities) && !m.modalities.includes("text") ? m.modalities[0] : "text").length === 0).map((m) => m.id)
  };
  // Budget-wise usable = at least one of its models passes registry + Budget Guard policy.
  out.budgetAllowed = provider.enabled && out.routableModels.length > 0;
  if (!live || simulation || !provider.enabled) return out;
  const disc = await discoverModels(provider, env, { fetchImpl });
  out.discovery = disc.ok ? { ok: true, count: disc.models.length } : disc;
  if (disc.ok) {
    out.connection = "reachable";
    out.pricing = comparePricing(models, disc.models);
  } else out.connection = "unreachable";
  if (a?.capabilities.credits && a.creditsPath && keyConfigured) {
    try {
      const res = await fetchImpl(base(provider) + a.creditsPath, { headers: { Authorization: "Bearer " + keyOf(env, provider) }, signal: AbortSignal.timeout(10_000), redirect: "manual" });
      out.credits = res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) ? { error: "redirect_refused" } : res.ok ? a.parseCredits(await res.json().catch(() => null)) : { error: "http_" + res.status };
      if (res.ok) out.connection = "authenticated";
    } catch { out.credits = { error: "unreachable" }; }
  }
  return out;
}

// ── Execution (pinned: exactly the model given, through the guarded transport) ──
function sim(env, model) {
  if (env?.OMNIA_SIMULATION !== "true" || !model.apiKeySecret || env[model.apiKeySecret]) return null;
  return { env: { ...env, [model.apiKeySecret]: "simulation-placeholder-not-a-key" }, fetchImpl: simulatorFetch };
}

export async function executeRequest(env, model, request, { fetchImpl = fetch } = {}) {
  const s = sim(env, model);
  const r = await completeAcross(s?.env || env, [model], request, { fetchImpl: s?.fetchImpl || fetchImpl });
  return { ...r, simulated: !!s };
}

export async function executeStream(env, model, request, { fetchImpl = fetch } = {}) {
  if (adapterOf(providerOf(model) || { adapter: model.adapter })?.capabilities.stream === false) return { ok: false, error: { code: "stream_unsupported" } };
  const s = sim(env, model);
  const r = await requestModel(s?.env || env, model, buildBody(model, { ...request, stream: true }), { fetchImpl: s?.fetchImpl || fetchImpl });
  return { ...r, simulated: !!s };
}

export async function executeToolCall(env, model, { messages, tools, maxTokens = 600 }, opts = {}) {
  if (model.toolCalling !== true) return { ok: false, error: "tool_calling_unsupported" };
  if (!Array.isArray(tools) || !tools.length) return { ok: false, error: "no_tools" };
  const r = await executeRequest(env, model, { messages, tools, maxTokens, temperature: 0 }, opts);
  return r.ok ? { ok: true, toolCalls: r.parsed.toolCalls, content: r.parsed.content, usage: r.parsed.usage, simulated: r.simulated } : r;
}

// ── Simulator (no network) ─────────────────────────────────────────────────────
const SIM_TEXT = "[SIMULATION] Réponse simulée : aucun fournisseur n'a été contacté.";
export async function simulatorFetch(url, init = {}) {
  const u = new URL(url);
  const headers = { "Content-Type": "application/json", "x-omnia-simulated": "1" };
  if (u.pathname.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200, headers });
  if (!u.pathname.endsWith("/chat/completions")) return new Response(JSON.stringify({ error: { code: "simulator_unsupported" } }), { status: 501, headers });
  const body = JSON.parse(init.body || "{}");
  const usage = { prompt_tokens: 0, completion_tokens: 0 };
  if (body.stream) {
    const chunks = [{ model: body.model, choices: [{ delta: { content: SIM_TEXT }, finish_reason: "stop" }] }, { model: body.model, choices: [], usage }];
    const text = chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n";
    return new Response(text, { status: 200, headers: { ...headers, "Content-Type": "text/event-stream" } });
  }
  return new Response(JSON.stringify({ model: body.model, choices: [{ message: { role: "assistant", content: SIM_TEXT }, finish_reason: "stop" }], usage }), { status: 200, headers });
}

/** Worker hook: env + fetch to use for chat/agents (simulation only when explicitly enabled). */
export function transportFor(env) {
  if (env?.OMNIA_SIMULATION !== "true") return { env, fetchImpl: (...a) => fetch(...a), simulated: false };
  const { models } = loadRegistry(env);
  const placeholders = {};
  for (const m of models) if (m.apiKeySecret && !env[m.apiKeySecret]) placeholders[m.apiKeySecret] = "simulation-placeholder-not-a-key";
  if (!Object.keys(placeholders).length) return { env, fetchImpl: (...a) => fetch(...a), simulated: false };
  // Any request for a model whose key is a placeholder is answered locally; real keys keep the real network.
  const realFetch = (...a) => fetch(...a);
  const simEnv = { ...env, ...placeholders };
  const fetchImpl = (url, init = {}) => String(init.headers?.Authorization || "").endsWith("simulation-placeholder-not-a-key") ? simulatorFetch(url, init) : realFetch(url, init);
  return { env: simEnv, fetchImpl, simulated: true };
}
