// OMNIA — direct provider probe (no Worker involved). Verifies, with the real key:
//   1. the model is listed by GET /v1/models (and tool support if exposed)
//   2. a completion answers with the exact model identity
//   3. a native tool call round-trip works (calculate → tool result → answer)
//   4. streaming preserves model identity, delivers content deltas and terminates cleanly
//      (reasoning deltas are reported as INFO: a provider that does not expose reasoning
//      is not the same as a model that does not reason, so it never fails the probe)
//   5. usage is reported and cost is computed
// Usage:
//   OPENROUTER_API_KEY=… node scripts/omnia-unlid-probe.mjs --provider openrouter      (FREE_PERMANENT, no spend)
//   UNLID_API_KEY=ul-… OMNIA_PAID_ENDPOINTS_ENABLED=true OMNIA_DAILY_BUDGET=0.05 OMNIA_MONTHLY_BUDGET=0.05 \
//     node scripts/omnia-unlid-probe.mjs --provider unlid                              (PAID: refused unless a human opts in)
//   OPENROUTER_API_KEY=… node scripts/omnia-unlid-probe.mjs --provider openrouter --single
//     (cycle B: 1 catalog read + exactly ONE inference request, no retry, reported cost must be 0)
// OpenRouter targets: GET /key is checked BEFORE any inference. The key must carry an explicit,
// coherent credit limit ≤ OMNIA_PROBE_MAX_KEY_LIMIT_USD (default 0, max 1); otherwise the probe
// stops (fail closed) without sending any inference request.
// Every request goes through the Budget Guard. Never prints the key.
// Exit code 0 only if every blocking check passes; 3 when the Budget Guard refuses the provider.
import { completeAcross, identityMatches } from "../cloudflare/omnia-provider.mjs";
import { authorize } from "../cloudflare/omnia-budget.mjs";

export const PROBE_TARGETS = Object.freeze({
  unlid: { baseUrl: "https://api.unlid.ai/v1", modelId: "deepseek-v4.1-flash-abliterated", keyEnv: "UNLID_API_KEY", access: "PAID", pricing: { inputUsdPerM: 0.13, outputUsdPerM: 0.48, cachedInputUsdPerM: 0.02 } },
  // Real id behind the "venice/uncensored:free" page (OpenRouter API page, checked 2026-12-10).
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", modelId: "cognitivecomputations/dolphin-mistral-24b-venice-edition:free", keyEnv: "OPENROUTER_API_KEY", access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0 }, toolCalling: false, keyLimitPath: "/key" }
});
const BUDGET_VARS = ["OMNIA_MONTHLY_BUDGET", "OMNIA_DAILY_BUDGET", "OMNIA_AUTO_TOPUP", "OMNIA_PAID_ENDPOINTS_ENABLED", "OMNIA_UNKNOWN_PRICE_ALLOWED", "OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED", "OMNIA_EUR_PER_USD"];
export const budgetEnvFrom = (source) => Object.fromEntries(BUDGET_VARS.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
/** Max credit limit accepted on the probe key (USD). Invalid → 0 (strictest); capped at 1. */
export function maxKeyLimitFrom(raw) {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 1) : 0;
}

/**
 * E2 — verify the key's credit limit through GET {base}/key (metadata, never billed).
 * Fail closed: unreachable, non-2xx, invalid JSON, missing/null limit (= unlimited),
 * non-numeric or negative values, remaining > limit, or limit above the allowed max.
 */
export async function verifyKeyLimit({ baseUrl, key, path = "/key", maxLimitUsd = 0, fetchImpl = fetch, timeoutMs = 10_000 }) {
  let res;
  try { res = await fetchImpl(baseUrl.replace(/\/+$/, "") + path, { headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { return { ok: false, reason: "key_limit_unverifiable", detail: e?.name === "TimeoutError" ? "délai dépassé" : "réseau" }; }
  if (!res.ok) return { ok: false, reason: "key_limit_unverifiable", detail: "HTTP " + res.status };
  const body = await res.json().catch(() => null);
  const d = body?.data;
  if (!d || typeof d !== "object" || Array.isArray(d)) return { ok: false, reason: "key_limit_unverifiable", detail: "réponse invalide" };
  if (!("limit" in d) || d.limit === null || d.limit === undefined) return { ok: false, reason: "key_limit_absent", detail: "aucune limite de crédits (clé illimitée)" };
  const num = (v) => typeof v === "number" && Number.isFinite(v);
  if (!num(d.limit) || d.limit < 0) return { ok: false, reason: "key_limit_ambiguous", detail: "limit non numérique ou négative" };
  if (!num(d.limit_remaining) || d.limit_remaining < 0 || d.limit_remaining > d.limit + 1e-9) return { ok: false, reason: "key_limit_ambiguous", detail: "limit_remaining absent ou incohérent" };
  if (d.limit > maxLimitUsd + 1e-9) return { ok: false, reason: "key_limit_too_high", detail: `limit=${d.limit} > max autorisé ${maxLimitUsd}` };
  return { ok: true, limit: d.limit, remaining: d.limit_remaining, detail: `limit=${d.limit} remaining=${d.limit_remaining} reset=${typeof d.limit_reset === "string" ? d.limit_reset : "aucun"} usage=${num(d.usage) ? d.usage : "?"} is_free_tier=${typeof d.is_free_tier === "boolean" ? d.is_free_tier : "?"}` };
}

// Run-scoped ledger: the daily/monthly caps apply to this probe run. It lives in this single
// process and nothing else writes to it, so transact() (an in-process exclusive queue) is a real
// atomicity guarantee here — unlike a shared KV namespace.
const runLedger = () => { const m = new Map(); let lock = Promise.resolve(); return { atomic: true, transact(fn) { const run = lock.then(() => fn()); lock = run.catch(() => {}); return run; }, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };

export async function probe({ baseUrl, key, modelId, provider = "unlid", access, pricing, toolCalling, single = false, maxKeyLimitUsd = 0, budgetEnv = {}, fetchImpl = fetch, timeoutMs = 90_000, log = console.log }) {
  const target = PROBE_TARGETS[provider] || {};
  // provider must match the staging registry so identity rules are identical to production code paths
  const model = { id: "probe-" + provider, provider, modelId: modelId || target.modelId, endpoint: baseUrl || target.baseUrl, apiKeySecret: "K", toolCalling: toolCalling ?? target.toolCalling ?? true, requireIdentity: true, timeoutMs, retries: 1, access: access || target.access || "UNKNOWN", pricing: pricing || target.pricing };
  modelId = model.modelId; baseUrl = model.endpoint;
  const env = { K: key, OMNIA_LEDGER: runLedger(), ...budgetEnv };
  const results = [];
  const check = (name, ok, detail, { blocking = true } = {}) => {
    results.push({ name, ok, detail, blocking });
    log(`${ok ? "PASS" : blocking ? "FAIL" : "INFO"}  ${name}${detail ? " — " + detail : ""}`);
  };
  const blocked = (reason) => { log(`BLOCKED  budget guard — ${reason} (access=${model.access}); aucune requête d'inférence envoyée`); return { ok: false, blocked: true, reason, results }; };
  const guard = () => authorize(env, model, { estimate: { promptTokens: 200, maxTokens: 120 } });
  // E2. Key credit limit first, before anything else on targets that expose it.
  if (target.keyLimitPath) {
    const k = await verifyKeyLimit({ baseUrl, key, path: target.keyLimitPath, maxLimitUsd: maxKeyLimitFrom(maxKeyLimitUsd), fetchImpl });
    check("key credit limit verified", k.ok, k.detail);
    if (!k.ok) return blocked(k.reason);
  }
  // 0. PAID / other classes: the Budget Guard decides before ANY request (zero request when refused).
  const free = model.access === "FREE_PERMANENT";
  if (!free) { const g = await guard(); if (!g.ok) return blocked(g.reason); }
  // 1. catalog (metadata only, never billed). For a free target, the zero price must be confirmed
  //    by the provider's own catalog: the registry declaration alone is not trusted.
  try {
    const r = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/models", { headers: { Authorization: "Bearer " + key } });
    const data = await r.json().catch(() => null);
    const entry = data?.data?.find?.((m) => m.id === modelId);
    check("catalog lists model", r.ok && !!entry, r.ok ? (entry ? `supports_tools=${entry.supports_tools ?? "?"} available=${entry.available ?? "?"} context=${entry.context_length ?? "?"}` : "absent du catalogue") : "HTTP " + r.status);
    if (free) {
      const p = entry?.pricing || {};
      const zero = ["prompt", "completion"].every((k) => p[k] !== undefined && p[k] !== null && Number(p[k]) === 0) && Object.values(p).every((v) => Number(v) === 0 || v === null || v === undefined);
      check("free price confirmed by provider catalog", zero, entry ? `pricing=${JSON.stringify(p).slice(0, 160)}` : "modèle absent");
      if (!zero) return blocked("free_pricing_unconfirmed");
      model.pricing = { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) };
    }
  } catch (e) { check("catalog lists model", false, e.message); if (free) return blocked("free_pricing_unconfirmed"); }
  if (free) { const g = await guard(); if (!g.ok) return blocked(g.reason); }
  if (single) {
    // Exactly one inference request: no retry, tiny output, strict identity, reported cost must be 0.
    model.retries = 0;
    const one = await completeAcross(env, [model], { messages: [{ role: "user", content: "Réponds uniquement : OK" }], maxTokens: 16, temperature: 0 }, { fetchImpl });
    const rejected = !one.ok ? one.attempts.filter((a) => a.reported !== undefined || a.reportedCostUsd !== undefined).at(-1) : null;
    check("single completion + strict identity", one.ok && typeof one.parsed.content === "string" && one.parsed.content.trim().length > 0, one.ok ? `model=${one.parsed.reportedModel} trace=${one.traceId} content=${JSON.stringify((one.parsed.content || "").slice(0, 40))}` : `${one.lastError || one.error}${rejected?.reported ? " (modèle renvoyé : " + rejected.reported + ")" : ""}`);
    const u = one.ok ? one.parsed.usage : null;
    // E1: even a rejected response reports the cost it carried (null = not reported, never 0).
    const reported = one.ok ? u?.reportedCostUsd : rejected?.reportedCostUsd ?? null;
    check("reported cost is exactly 0", reported === 0, u ? `in=${u.input} out=${u.output} cost=${reported ?? "non renvoyé"}` : `réponse rejetée — coût renvoyé : ${reported ?? "non renvoyé"}`);
    check("usage reported", !!u && u.input > 0, u ? `in=${u.input} out=${u.output}` : "absent");
    return { ok: results.every((r) => r.ok || !r.blocking), results, single: true };
  }
  // 2. identity
  const a = await completeAcross(env, [model], { messages: [{ role: "user", content: "Réponds uniquement : OK" }], maxTokens: 50, temperature: 0 }, { fetchImpl });
  check("completion + strict identity", a.ok, a.ok ? `model=${a.parsed.reportedModel} trace=${a.traceId}` : `${a.lastError || a.error}`);
  // 3. Streaming: validate HTTP, exact model identity, content and reasoning deltas.
  try {
    const gate = await authorize(env, model, { estimate: { promptTokens: 30, maxTokens: 120 } });
    if (!gate.ok) throw new Error("budget_refused:" + gate.reason);
    const r = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "Réponds brièvement et utilise ton raisonnement." }], max_tokens: 120, temperature: 0, stream: true, stream_options: { include_usage: true } }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const raw = await r.text();
    const dataLines = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
    const done = dataLines.includes("[DONE]");
    const payloads = dataLines.filter((line) => line !== "[DONE]");
    const chunks = payloads.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const malformed = payloads.length - chunks.length;
    const reported = chunks.map((chunk) => chunk.model).filter((value) => typeof value === "string");
    // same rule as the adapter: exact id, configured provider namespace or explicit alias
    const identityOk = reported.length > 0 && reported.every((value) => identityMatches(value, model) === null);
    const choices = chunks.flatMap((chunk) => chunk.choices || []);
    const deltas = choices.map((choice) => choice.delta || {});
    const contentOk = deltas.some((delta) => typeof delta.content === "string" && delta.content.length > 0);
    const reasoningOk = deltas.some((delta) => (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) || (typeof delta.reasoning === "string" && delta.reasoning.length > 0));
    const finish = choices.map((choice) => choice.finish_reason).find((v) => typeof v === "string") || null;
    check("stream identity + content", r.ok && identityOk && contentOk && malformed === 0, r.ok ? `chunks=${chunks.length} malformed=${malformed} model=${reported[0] || "missing"}` : "HTTP " + r.status);
    check("stream termination", r.ok && (done || !!finish), r.ok ? `[DONE]=${done} finish_reason=${finish ?? "none"}` : "HTTP " + r.status);
    check("stream reasoning delta", r.ok && reasoningOk, reasoningOk ? "reasoning delta present" : "no reasoning delta exposed by the provider (not proof of absent reasoning)", { blocking: false });
  } catch (e) {
    check("stream identity + content", false, e.message);
    check("stream termination", false, e.message);
    check("stream reasoning delta", false, e.message, { blocking: false });
  }
  // 4. tool round-trip
  const tools = [{ type: "function", function: { name: "calculate", description: "Évalue une expression arithmétique.", parameters: { type: "object", additionalProperties: false, properties: { expression: { type: "string" } }, required: ["expression"] } } }];
  const messages = [{ role: "system", content: "Utilise l'outil calculate pour tout calcul." }, { role: "user", content: "Combien font 48 × 1957 ? Utilise l'outil." }];
  let usage = a.ok ? a.parsed.usage : null, cost = a.ok ? a.parsed.costUsd : null;
  if (!model.toolCalling) {
    check("native tool_call emitted", false, "tool calling non déclaré pour ce modèle : non testé", { blocking: false });
  } else {
  const t1 = await completeAcross(env, [model], { messages, tools, maxTokens: 400, temperature: 0 }, { fetchImpl });
  const tc = t1.ok ? t1.parsed.toolCalls[0] : null;
  check("native tool_call emitted", !!tc && tc.name === "calculate", tc ? `${tc.name}(${tc.arguments})` : t1.ok ? "aucun appel d'outil" : t1.lastError);
  if (t1.ok) { usage = t1.parsed.usage; cost = (cost || 0) + (t1.parsed.costUsd || 0); }
  if (tc) {
    messages.push({ role: "assistant", content: t1.parsed.content, tool_calls: [{ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] });
    messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ result: 93936 }) });
    const t2 = await completeAcross(env, [model], { messages, tools, maxTokens: 400, temperature: 0 }, { fetchImpl });
    check("tool result round-trip", t2.ok && /93[\s., ]?936/.test(t2.parsed.content || ""), t2.ok ? (t2.parsed.content || "").slice(0, 80) : t2.lastError);
    if (t2.ok) { usage = t2.parsed.usage; cost = (cost || 0) + (t2.parsed.costUsd || 0); }
  }
  }
  // 5. usage / cost
  check("usage reported", !!usage && usage.input > 0, usage ? `in=${usage.input} out=${usage.output} cached=${usage.cached} reasoning=${usage.reasoning} cost≈$${(cost ?? 0).toFixed(6)}` : "absent");
  return { ok: results.every((r) => r.ok || !r.blocking), results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
  const provider = arg("--provider", "unlid");
  const target = PROBE_TARGETS[provider];
  if (!target) { console.error("fournisseur inconnu : " + provider); process.exit(2); }
  const key = process.env[target.keyEnv];
  if (!key) { console.error(target.keyEnv + " manquant"); process.exit(2); }
  const single = process.argv.includes("--single");
  if (single && target.access !== "FREE_PERMANENT") { console.error("--single est réservé aux cibles gratuites"); process.exit(2); }
  const out = await probe({ provider, single, maxKeyLimitUsd: process.env.OMNIA_PROBE_MAX_KEY_LIMIT_USD, baseUrl: arg("--base", target.baseUrl), key, modelId: arg("--model", target.modelId), budgetEnv: budgetEnvFrom(process.env) });
  process.exit(out.blocked ? 3 : out.ok ? 0 : 1);
}
