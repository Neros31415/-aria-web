// OMNIA provider adapter — one hardened transport for every OpenAI-compatible
// chat endpoint declared in the compliant registry (first target: Unlid).
//
// Responsibilities: server-side auth, idempotent retries with backoff, timeouts,
// error classification, strict model-identity checks, native tool_calls and
// reasoning parsing, usage + cost accounting. It never chooses a model: callers
// pass registry candidates, which are compliant by construction.

import { authorize, settle, providerOf } from "./omnia-budget.mjs";
import { sanitizeProviderString } from "./omnia-secrets.mjs";

export const PROVIDER_DEFAULTS = Object.freeze({
  timeoutMs: 60_000,        // per HTTP attempt (reasoning models can take > 25 s)
  retries: 2,               // extra attempts on retryable failures (same model)
  retryBaseMs: 600,         // exponential backoff base
  maxRetryAfterMs: 15_000   // longest 429 retry-after we are willing to wait
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cfg = (model, key) => (Number.isFinite(model?.[key]) ? model[key] : PROVIDER_DEFAULTS[key]);

/**
 * Strict identity: exact id (case-insensitive, optional "provider/" prefix) or an explicitly accepted alias.
 * V5: a missing identity is rejected by default (fail closed); `requireIdentity: false` on a model is
 * the only, explicit, opt-out (a response is then accepted without identity, never with a wrong one).
 */
export function identityMatches(reported, model) {
  if (typeof reported !== "string" || !reported) return model.requireIdentity === false ? null : "model_identity_missing";
  const providerPrefix = typeof model.provider === "string" && model.provider.trim()
    ? model.provider.trim().toLowerCase() + "/"
    : null;
  const norm = (value) => {
    const normalized = value.trim().toLowerCase();
    return providerPrefix && normalized.startsWith(providerPrefix)
      ? normalized.slice(providerPrefix.length)
      : normalized;
  };
  const accepted = [model.modelId, ...(Array.isArray(model.acceptedIdentities) ? model.acceptedIdentities : [])].map(norm);
  return accepted.includes(norm(reported)) ? null : "model_identity_mismatch";
}

/**
 * Map an HTTP failure to an OMNIA error code and a retry/skip decision.
 * V7: the provider's error text is NEVER kept (it may echo request headers, i.e. the key);
 * only the status and the provider's short error code drive the classification.
 */
export function classifyError(status, body, headers) {
  const code = String(body?.error?.code || body?.error?.type || body?.code || (typeof body?.error === "string" ? body.error : "") || "").toLowerCase().slice(0, 80);
  const retryAfter = Number(headers?.get?.("retry-after"));
  if (status === 0 || (status >= 300 && status < 400)) return { code: "redirect_refused", retryable: false, skipModel: true };
  if (status === 401 || status === 403 || code.includes("upstream_auth")) return { code: status === 401 ? "invalid_api_key" : code.includes("upstream_auth") ? "upstream_auth_error" : "forbidden", retryable: false, skipModel: true };
  if (status === 402 || code.includes("upstream_billing")) return { code: status === 402 ? "insufficient_balance" : "upstream_billing_error", retryable: false, skipModel: true };
  if (status === 400 && code.includes("context_length")) return { code: "context_length_exceeded", retryable: false, skipModel: false };
  if (status === 404) return { code: "model_not_found", retryable: false, skipModel: true };
  if (status === 429) {
    if (code.includes("budget")) return { code: code.includes("account") ? "account_budget_exceeded" : "key_budget_exceeded", retryable: false, skipModel: true };
    return { code: "rate_limited", retryable: true, skipModel: true, retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : null };
  }
  if (status === 503 && code.includes("paused")) return { code: "model_paused", retryable: false, skipModel: true };
  if (status >= 500) return { code: "upstream_error_" + status, retryable: true, skipModel: true };
  return { code: "provider_rejected_" + status, retryable: false, skipModel: false };
}

const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };
/**
 * V7: a key belongs to its provider's endpoint. A model that uses a provider's key
 * (inherited or named explicitly) must target that provider's origin; otherwise the key
 * would be sent to another host. Fails closed when the provider declares no endpoint.
 */
export function keyEndpointIssue(model, providers = []) {
  if (!model?.apiKeySecret) return null;
  for (const p of providers) {
    if (!p || !p.apiKeySecret || p.apiKeySecret !== model.apiKeySecret) continue;
    const po = originOf(p.endpoint), mo = originOf(model.endpoint);
    if (!po || !mo || po !== mo) return "endpoint_key_mismatch";
  }
  return null;
}

/** Normalize usage from OpenAI-compatible bodies (incl. cached and reasoning token details). */
export function normalizeUsage(u) {
  if (!u || typeof u !== "object") return null;
  return {
    input: Number(u.prompt_tokens) || 0,
    output: Number(u.completion_tokens) || 0,
    cached: Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens) || 0,
    reasoning: Number(u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens) || 0,
    reportedCostUsd: Number.isFinite(Number(u.cost)) ? Number(u.cost) : Number.isFinite(Number(u.cost_usd)) ? Number(u.cost_usd) : null
  };
}

/**
 * Cost in USD: provider-reported when present, else computed from a non-zero registry price
 * (per 1M tokens; cached input discounted). Returns null when the cost is unknown: a declared
 * price of zero is an assumption, not a measurement, so it never turns an unknown cost into 0.
 */
export function costOf(usage, pricing) {
  if (!usage) return null;
  if (usage.reportedCostUsd != null) return +usage.reportedCostUsd.toFixed(6);
  if (!pricing || !Number.isFinite(pricing.inputUsdPerM) || !Number.isFinite(pricing.outputUsdPerM)) return null;
  if (pricing.inputUsdPerM === 0 && pricing.outputUsdPerM === 0 && !(pricing.cachedInputUsdPerM > 0)) return null;
  const cachedRate = Number.isFinite(pricing.cachedInputUsdPerM) ? pricing.cachedInputUsdPerM : pricing.inputUsdPerM;
  const fresh = Math.max(0, usage.input - usage.cached);
  return +((fresh * pricing.inputUsdPerM + usage.cached * cachedRate + usage.output * pricing.outputUsdPerM) / 1e6).toFixed(6);
}

/** Parse a non-streaming chat completion. */
export function parseCompletion(data, model) {
  const choice = data?.choices?.[0];
  const msg = choice?.message;
  // Usage (and the provider-reported cost) is read BEFORE any rejection, so a refused
  // response is still accounted for.
  const usage = normalizeUsage(data?.usage);
  if (!msg) return { ok: false, code: "empty_response", usage };
  const identity = identityMatches(data.model, model);
  if (identity) return { ok: false, code: identity, reported: sanitizeProviderString(data.model), usage };
  const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
    .filter((c) => c && (c.type === undefined || c.type === "function") && typeof c.function?.name === "string")
    .map((c, i) => ({ id: String(c.id || "call_" + i).slice(0, 64), name: c.function.name.slice(0, 64), arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) }));
  const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : typeof msg.reasoning === "string" ? msg.reasoning : null;
  return { ok: true, content: typeof msg.content === "string" ? msg.content : null, toolCalls, reasoning, finishReason: choice.finish_reason || null, usage, costUsd: costOf(usage, model.pricing), reportedModel: sanitizeProviderString(data.model) };
}

const PER_MESSAGE_OVERHEAD_TOKENS = 16;
/** Upper-bound token estimate for a chat request body (see requestModel). */
export function estimatePromptAndOutput(body) {
  const bytes = new TextEncoder().encode(JSON.stringify({ messages: body?.messages ?? null, tools: body?.tools ?? null })).length;
  const count = Array.isArray(body?.messages) ? body.messages.length : 0;
  const max = Number(body?.max_tokens);
  return { promptTokens: bytes + PER_MESSAGE_OVERHEAD_TOKENS * (count + 1), maxTokens: Number.isInteger(max) && max > 0 ? max : NaN };
}

/** Build the provider request body (model-specific options are opt-in via registry fields). */
export function buildBody(model, { messages, tools, maxTokens, temperature, stream }) {
  const body = { model: model.modelId, messages: typeof messages === "function" ? messages(model) : messages, max_tokens: Math.min(maxTokens || 900, Number.isFinite(model.maxOutputTokens) ? model.maxOutputTokens : Infinity), temperature, stream: !!stream };
  if (stream) body.stream_options = { include_usage: true };
  if (tools?.length && model.toolCalling === true) { body.tools = tools; body.tool_choice = "auto"; }
  if (model.reasoning && typeof model.reasoning === "object") {
    const r = {};
    if (typeof model.reasoning.enabled === "boolean") r.enabled = model.reasoning.enabled;
    if (["low", "medium", "high"].includes(model.reasoning.effort)) r.effort = model.reasoning.effort;
    if (typeof model.reasoning.exclude === "boolean") r.exclude = model.reasoning.exclude;
    if (Object.keys(r).length) body.reasoning = r;
  }
  return body;
}

/**
 * POST {endpoint}/chat/completions for ONE model, with retries on retryable failures.
 * Returns { ok:true, response, attempts } (streaming: raw Response) or { ok:false, error, skipModel, attempts }.
 */
export async function requestModel(env, model, body, { fetchImpl = fetch, onAttempt } = {}) {
  const key = model.apiKeySecret ? env?.[model.apiKeySecret] : null;
  if (model.apiKeySecret && !key) return { ok: false, error: { code: "api_key_secret_missing", retryable: false, skipModel: true }, attempts: [] };
  // Budget Guard: last check before the request leaves the Worker (cannot be bypassed by callers).
  const provider = providerOf(model);
  const bound = keyEndpointIssue(model, provider ? [provider] : []);
  if (bound) { const refusal = { id: model.id, n: 0, status: bound, code: bound }; onAttempt?.(refusal); return { ok: false, error: { code: bound, retryable: false, skipModel: true }, skipModel: true, attempts: [refusal] }; }
  // Conservative estimate (upper bound): byte-level tokenizers emit at most one token per UTF-8
  // byte, so the bytes of everything the provider reads as prompt (messages AND tool schemas)
  // plus a per-message template allowance bound the prompt tokens. max_tokens must be a positive
  // integer, otherwise the output (and the cost) is unbounded and the estimate is refused.
  const estimate = estimatePromptAndOutput(body);
  const gate = await authorize(env, model, { provider, estimate });
  if (!gate.ok) {
    const refusal = { id: model.id, n: 0, status: "budget_refused", code: gate.reason };
    onAttempt?.(refusal);
    return { ok: false, error: { code: "budget_refused", reason: gate.reason, retryable: false, skipModel: true }, skipModel: true, attempts: [refusal], budget: { reason: gate.reason, access: gate.access } };
  }
  const reservation = gate.reservation;
  const idempotencyKey = crypto.randomUUID();
  const attempts = [];
  const maxAttempts = 1 + Math.max(0, Math.min(4, cfg(model, "retries")));
  for (let n = 0; n < maxAttempts; n++) {
    // Each retry is a new billable / quota-counted request: it is authorized like the first one.
    if (n > 0) {
      const again = await authorize(env, model, { provider, estimate });
      if (!again.ok) {
        const refusal = { id: model.id, n: n + 1, status: "budget_refused", code: again.reason };
        attempts.push(refusal); onAttempt?.(refusal);
        return { ok: false, error: { code: "budget_refused", reason: again.reason, retryable: false, skipModel: true }, skipModel: true, attempts, budget: { reason: again.reason, access: again.access } };
      }
    }
    const ctrl = new AbortController();
    const timeoutMs = cfg(model, "timeoutMs");
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const started = Date.now();
    let failure;
    try {
      const headers = { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey, "User-Agent": "OMNIA-brain/4" };
      if (key) headers.Authorization = "Bearer " + key;
      // V7: never follow a redirect (the request carries the key); a 3xx is a failure.
      const res = await fetchImpl(model.endpoint.replace(/\/+$/, "") + "/chat/completions", { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal, redirect: "manual" });
      const traceId = sanitizeProviderString(res.headers?.get?.("x-unlid-trace-id") || res.headers?.get?.("x-request-id") || null, env, 80);
      if (res.ok && res.type !== "opaqueredirect") {
        const attempt = { id: model.id, n: n + 1, status: res.status, latencyMs: Date.now() - started, traceId };
        attempts.push(attempt); onAttempt?.(attempt);
        if (body.stream) { clearTimeout(timer); return { ok: true, response: res, attempts, abort: () => ctrl.abort(), traceId, reservation }; }
        const data = await res.json().catch(() => null);
        clearTimeout(timer);
        if (!data) return { ok: false, error: { code: "invalid_json", retryable: false, skipModel: true }, attempts };
        return { ok: true, data, attempts, traceId, reservation };
      }
      const errBody = res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) ? null : await res.json().catch(() => null);
      failure = classifyError(res.type === "opaqueredirect" ? 0 : res.status, errBody, res.headers);
      attempts.push({ id: model.id, n: n + 1, status: res.status, code: failure.code, latencyMs: Date.now() - started, traceId });
    } catch (e) {
      failure = e.name === "AbortError" ? { code: "timeout", retryable: true, skipModel: true } : { code: "unreachable", retryable: true, skipModel: true };
      attempts.push({ id: model.id, n: n + 1, status: failure.code, code: failure.code, latencyMs: Date.now() - started });
    } finally { clearTimeout(timer); }
    onAttempt?.(attempts.at(-1));
    if (!failure.retryable || n === maxAttempts - 1) return { ok: false, error: failure, skipModel: failure.skipModel, attempts };
    let wait = cfg(model, "retryBaseMs") * 2 ** n * (0.8 + Math.random() * 0.4);
    if (failure.code === "rate_limited") {
      if (failure.retryAfterMs != null && failure.retryAfterMs > PROVIDER_DEFAULTS.maxRetryAfterMs) return { ok: false, error: failure, skipModel: true, attempts };
      if (failure.retryAfterMs != null) wait = failure.retryAfterMs;
    }
    await sleep(wait);
  }
  return { ok: false, error: { code: "exhausted", retryable: false, skipModel: true }, attempts };
}

/**
 * Non-streaming completion across an ordered list of COMPLIANT candidates.
 * Moves to the next candidate only when the failure is model-specific (skipModel).
 */
export async function completeAcross(env, models, request, { fetchImpl = fetch } = {}) {
  const attempts = [];
  let lastError = null;
  for (const model of models.slice(0, 3)) {
    const body = buildBody(model, { ...request, stream: false });
    const r = await requestModel(env, model, body, { fetchImpl });
    attempts.push(...r.attempts);
    if (!r.ok) { lastError = r.error; if (r.error.skipModel === false) return { ok: false, error: r.error.code, lastError: r.error.code, attempts }; continue; }
    const parsed = parseCompletion(r.data, model);
    if (parsed.reported) parsed.reported = sanitizeProviderString(parsed.reported, env);
    if (parsed.reportedModel) parsed.reportedModel = sanitizeProviderString(parsed.reportedModel, env);
    // Real cost first (null = unknown, never assumed 0), then the verdict. A response from the
    // wrong model (or without identity) blocks this model durably, with whatever cost it reported.
    const actualUsd = costOf(parsed.usage, model.pricing);
    const violation = !parsed.ok && /^model_identity/.test(parsed.code) ? parsed.code : null;
    // settle() never throws; when it could not record, the model is locked (fail closed) and the
    // already-produced answer is flagged: the cost was incurred whether or not it is delivered.
    const settled = await settle(env, r.reservation, { actualUsd, violation, reportedModel: parsed.reported ?? null });
    const ledgerState = settled?.ok === false ? "unrecorded" : "recorded";
    if (!parsed.ok) { attempts.push({ id: model.id, status: parsed.code, reported: parsed.reported, reportedCostUsd: parsed.usage?.reportedCostUsd ?? null, ledger: ledgerState }); lastError = { code: parsed.code }; continue; }
    return { ok: true, model, parsed, attempts, traceId: r.traceId, ledger: ledgerState };
  }
  return { ok: false, error: models.length ? "compliant_models_unavailable" : "no_compliant_model", lastError: lastError?.code || null, attempts };
}

/** Public, secret-free provider descriptor for /models. */
export function describeProvider(model) {
  return {
    timeoutMs: cfg(model, "timeoutMs"), retries: cfg(model, "retries"),
    maxOutputTokens: Number.isFinite(model.maxOutputTokens) ? model.maxOutputTokens : null,
    requireIdentity: model.requireIdentity === true, acceptedIdentities: Array.isArray(model.acceptedIdentities) ? model.acceptedIdentities.slice(0, 5) : [],
    reasoning: model.reasoning && typeof model.reasoning === "object" ? { effort: model.reasoning.effort ?? null, exclude: model.reasoning.exclude ?? null } : null
  };
}
