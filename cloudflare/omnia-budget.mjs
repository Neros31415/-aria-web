// OMNIA Budget Guard — server-side financial control for every provider call.
//
// Default policy (cycle A, budget 0 €):
//   OMNIA_MONTHLY_BUDGET=0  OMNIA_DAILY_BUDGET=0  OMNIA_AUTO_TOPUP=false
//   OMNIA_PAID_ENDPOINTS_ENABLED=false  OMNIA_UNKNOWN_PRICE_ALLOWED=false
//   OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED=false
//
// Access classes (per provider and per model, model wins):
//   FREE_PERMANENT  allowed while its quotas last; pricing MUST be declared, all zero, and
//                   re-checked recently (pricing.checkedAt ≤ OMNIA_FREE_PRICING_MAX_AGE_DAYS, default 30)
//   LOCAL           allowed only for loopback endpoints (no infrastructure cost for OMNIA)
//   FREE_TRIAL      promotional credits: refused unless explicitly enabled; must declare the real
//                   (post-trial) price, so the call is still charged against the budget
//   PAID            refused unless paid endpoints are enabled AND a non-zero budget exists
//   UNKNOWN         always refused (missing / unverifiable price is never "free")
// Freeness is never inferred from a model name (":free" suffixes are ignored).
//
// Enforcement points (no bypass): the static check is part of the registry's
// complianceIssues() (so non-free models are never candidates), and authorize()
// runs inside the HTTP transport (requestModel / media adapter) right before
// the request leaves the Worker. A model is refused if either check fails.

export const ACCESS_CLASSES = Object.freeze(["FREE_PERMANENT", "FREE_TRIAL", "PAID", "LOCAL", "UNKNOWN"]);

// Link between a loaded model and its declared provider (set by the registry loader).
const PROVIDER_OF = new WeakMap();
export const bindProvider = (model, provider) => { if (model && provider) PROVIDER_OF.set(model, provider); return model; };
export const providerOf = (model) => (model && typeof model === "object" ? PROVIDER_OF.get(model) || null : null);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_LOG = 200;

const num = (v) => {
  if (v === undefined || v === null || v === "") return { value: 0, valid: true };
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? { value: n, valid: true } : { value: 0, valid: false };
};
const flag = (v) => String(v ?? "false").trim().toLowerCase() === "true";

/** Effective budget configuration. Invalid values fail closed (0 / false) and are reported. */
export function budgetConfig(env = {}) {
  const violations = [];
  const monthly = num(env.OMNIA_MONTHLY_BUDGET), daily = num(env.OMNIA_DAILY_BUDGET), rate = num(env.OMNIA_EUR_PER_USD);
  if (!monthly.valid) violations.push("invalid_monthly_budget");
  if (!daily.valid) violations.push("invalid_daily_budget");
  const autoTopup = flag(env.OMNIA_AUTO_TOPUP);
  if (autoTopup) violations.push("auto_topup_forbidden");
  const unknownFlag = flag(env.OMNIA_UNKNOWN_PRICE_ALLOWED);
  if (unknownFlag) violations.push("unknown_price_flag_ignored");
  return {
    monthlyEur: monthly.value,
    dailyEur: daily.value,
    autoTopup,
    paidEnabled: flag(env.OMNIA_PAID_ENDPOINTS_ENABLED),
    promotionalEnabled: flag(env.OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED),
    unknownPriceAllowed: false, // an unpriced call cannot be budgeted: always refused
    // USD→EUR conversion used for budget checks. Default 1.0 deliberately over-estimates EUR spend.
    eurPerUsd: rate.valid && rate.value > 0 ? rate.value : 1,
    violations
  };
}

export function accessOf(model, provider) {
  const raw = model?.access ?? provider?.access;
  return ACCESS_CLASSES.includes(raw) ? raw : "UNKNOWN";
}

function pricingNumbers(pricing) {
  if (!pricing || typeof pricing !== "object") return null;
  const values = Object.entries(pricing).filter(([k]) => /Usd/.test(k)).map(([, v]) => v);
  if (!values.length || values.some((v) => !(Number.isFinite(v) && v >= 0))) return null;
  return values;
}
const isLoopback = (endpoint) => { try { return LOOPBACK.has(new URL(endpoint).hostname); } catch { return false; } };

/**
 * Static policy issues for a model (no I/O). Empty = the class itself allows the call.
 * Used by the registry (routability) and by authorize() (last line before the network).
 */
const DAY_MS = 86_400_000;
function freePricingAgeIssue(pricing, env, now) {
  const raw = Number(env?.OMNIA_FREE_PRICING_MAX_AGE_DAYS);
  const maxDays = Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 90) : 30;
  const checked = typeof pricing?.checkedAt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(pricing.checkedAt) ? Date.parse(pricing.checkedAt + "T00:00:00Z") : NaN;
  if (!Number.isFinite(checked)) return "free_pricing_unchecked";
  if (checked > now.getTime() + DAY_MS) return "free_pricing_unchecked"; // a date in the future is not a check
  return now.getTime() - checked > maxDays * DAY_MS ? "free_pricing_stale" : null;
}

export function policyIssues(model, env, provider, now = new Date()) {
  const cfg = budgetConfig(env);
  const access = accessOf(model, provider);
  const issues = [];
  if (provider?.autoTopup === true && access !== "LOCAL") issues.push("provider_auto_topup_enabled");
  if (access === "UNKNOWN") issues.push("access_unknown");
  else if (access === "LOCAL") { if (!isLoopback(model.endpoint)) issues.push("local_endpoint_not_loopback"); }
  else if (access === "FREE_PERMANENT") {
    const values = pricingNumbers(model.pricing);
    if (!values) issues.push("free_pricing_undeclared");
    else if (values.some((v) => v !== 0)) issues.push("free_pricing_inconsistent");
    else { const age = freePricingAgeIssue(model.pricing, env, now); if (age) issues.push(age); }
  } else if (access === "FREE_TRIAL") {
    if (!cfg.promotionalEnabled) issues.push("promotional_endpoints_disabled");
    // Trial credits are temporary: the real price must be declared so the budget still applies.
    const tv = pricingNumbers(model.pricing);
    if (!tv || tv.every((v) => v === 0)) issues.push("trial_price_undeclared");
    if (cfg.autoTopup) issues.push("auto_topup_forbidden");
  } else if (access === "PAID") {
    if (!cfg.paidEnabled) issues.push("paid_endpoints_disabled");
    if (!pricingNumbers(model.pricing)) issues.push("pricing_unknown");
    if (cfg.dailyEur <= 0 || cfg.monthlyEur <= 0) issues.push("budget_zero");
    if (cfg.autoTopup) issues.push("auto_topup_forbidden");
  }
  return issues;
}

/** Worst-case cost estimate in USD for a request (null = cannot be estimated). */
export function estimateCostUsd(model, { promptTokens = 0, maxTokens = 0, images = 0, seconds = 0 } = {}) {
  const access = accessOf(model);
  if (access === "FREE_PERMANENT" || access === "LOCAL") return 0;
  const p = model?.pricing;
  if (!pricingNumbers(p)) return null;
  let usd = 0;
  if (Number.isFinite(p.inputUsdPerM)) usd += (promptTokens * p.inputUsdPerM) / 1e6;
  if (Number.isFinite(p.outputUsdPerM)) usd += (maxTokens * p.outputUsdPerM) / 1e6;
  if (Number.isFinite(p.perRequestUsd)) usd += p.perRequestUsd;
  if (Number.isFinite(p.perImageUsd)) usd += images * p.perImageUsd;
  if (Number.isFinite(p.perSecondUsd)) usd += seconds * p.perSecondUsd;
  return +usd.toFixed(6);
}

// ── Ledger ────────────────────────────────────────────────────────────────────
// KV-compatible store ({get(k,"json"), put(k,v,opts)}). Without the OMNIA_LEDGER
// binding a per-isolate memory ledger is used: enough for free-tier quotas, but
// PAID calls are refused (spend must be durable).
const memoryStore = new Map();
export const memoryLedger = {
  durable: false,
  async get(k) { const v = memoryStore.get(k); return v === undefined ? null : JSON.parse(v); },
  async put(k, v) { memoryStore.set(k, typeof v === "string" ? v : JSON.stringify(v)); }
};
export function resetMemoryLedger() { memoryStore.clear(); minuteCounts.clear(); }

function ledgerFor(env) {
  const kv = env?.OMNIA_LEDGER;
  // Ledger records expire after 40 days, except pricing blocks: those stay until a human removes them.
  if (kv && typeof kv.get === "function" && typeof kv.put === "function") return { durable: true, get: (k) => kv.get(k, "json"), put: (k, v) => kv.put(k, JSON.stringify(v), k.startsWith("budget:blocked:") ? {} : { expirationTtl: 40 * 86400 }) };
  return memoryLedger;
}

// One promise chain per isolate serializes read-modify-write on the ledger so
// parallel requests cannot both pass a check that only one of them fits in.
let chain = Promise.resolve();
const serialize = (fn) => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };
const minuteCounts = new Map();  // `${scope}:${minute}` → n (per isolate)

const dayKey = (d) => d.toISOString().slice(0, 10);
const monthKey = (d) => d.toISOString().slice(0, 7);
const scopeOf = (model, provider) => ({ model: model.id, provider: provider?.id || model.provider || null });

async function log(ledger, now, entry) {
  const key = "budget:log:" + dayKey(now);
  const list = (await ledger.get(key)) || [];
  list.push({ at: now.toISOString(), ...entry });
  await ledger.put(key, list.slice(-MAX_LOG));
}

/**
 * Authorize one provider call. Returns { ok:true, reservation } or { ok:false, reason, issues }.
 * Never throws; any internal failure refuses the call (fail closed).
 */
export async function authorize(env, model, { provider, estimate = {}, now = new Date(), attempts = 1 } = {}) {
  const ledger = ledgerFor(env);
  const access = accessOf(model, provider);
  const scope = scopeOf(model, provider);
  return serialize(async () => {
    try {
      const deny = async (reason, extra = {}) => { await log(ledger, now, { decision: "deny", reason, access, ...scope, ...extra }); return { ok: false, reason, access, ...extra }; };
      const issues = policyIssues(model, env, provider, now);
      if (issues.length) return deny(issues[0], { issues });
      const blocked = await ledger.get("budget:blocked:" + model.id);
      if (blocked?.reason) return deny(blocked.reason === "reported_cost_on_free_model" ? "pricing_changed" : "model_blocked", { detail: blocked.reason });
      const day = dayKey(now), month = monthKey(now);
      const dayRec = (await ledger.get("budget:day:" + day)) || { spentUsd: 0, requests: {}, providers: {} };
      // Quotas (free tiers): per model and per provider, per day; per minute per isolate.
      const mLimit = model.limits?.requestsPerDay, pLimit = provider?.limits?.requestsPerDay;
      if (Number.isFinite(mLimit) && (dayRec.requests[scope.model] || 0) + attempts > mLimit) return deny("quota_exhausted_daily", { limit: mLimit });
      if (scope.provider && Number.isFinite(pLimit) && (dayRec.providers[scope.provider] || 0) + attempts > pLimit) return deny("provider_quota_exhausted_daily", { limit: pLimit });
      const minute = Math.floor(now.getTime() / 60_000);
      const rpm = model.limits?.requestsPerMinute ?? provider?.limits?.requestsPerMinute;
      const minuteKey = `${scope.provider || scope.model}:${minute}`;
      if (Number.isFinite(rpm) && (minuteCounts.get(minuteKey) || 0) + 1 > rpm) return deny("quota_exhausted_minute", { limit: rpm });
      // Spend (PAID only — free classes estimate to 0).
      let usd = estimateCostUsd({ ...model, access }, estimate);
      if (usd === null) return deny("cost_unestimable");
      if (usd > 0) {
        if (!ledger.durable) return deny("ledger_unavailable");
        const cfg = budgetConfig(env);
        const monthRec = (await ledger.get("budget:month:" + month)) || { spentUsd: 0 };
        // The estimate is written to the ledger now (inside the serialized section), so a
        // parallel call sees it immediately; settle() later replaces it with the real cost.
        const eur = (x) => x * cfg.eurPerUsd;
        if (eur(dayRec.spentUsd + usd) > cfg.dailyEur) return deny("daily_budget_exhausted", { estimateUsd: usd });
        if (eur(monthRec.spentUsd + usd) > cfg.monthlyEur) return deny("monthly_budget_exhausted", { estimateUsd: usd });
        monthRec.spentUsd = +(monthRec.spentUsd + usd).toFixed(6);
        await ledger.put("budget:month:" + month, monthRec);
        dayRec.spentUsd = +(dayRec.spentUsd + usd).toFixed(6);
      }
      dayRec.requests[scope.model] = (dayRec.requests[scope.model] || 0) + attempts;
      if (scope.provider) dayRec.providers[scope.provider] = (dayRec.providers[scope.provider] || 0) + attempts;
      await ledger.put("budget:day:" + day, dayRec);
      minuteCounts.set(minuteKey, (minuteCounts.get(minuteKey) || 0) + 1);
      const reservation = { id: crypto.randomUUID(), modelId: model.id, access, estimateUsd: usd, day, month };
      await log(ledger, now, { decision: "allow", access, ...scope, estimateUsd: usd });
      return { ok: true, reservation };
    } catch {
      return { ok: false, reason: "budget_guard_error", access };
    }
  });
}

/**
 * Settle a reservation with the actual cost.
 *   actualUsd  real cost (provider-reported or computed from a non-zero price); null = unknown.
 *              An unknown cost is journaled as such, never recorded as 0.
 *   violation  non-conformity of the response (e.g. model_identity_mismatch): the model is
 *              blocked durably, and its reported cost (if any) is still recorded.
 * A free/local model that reports a non-zero cost is blocked until a human re-verifies its pricing.
 */
export async function settle(env, reservation, { actualUsd = null, violation = null, reportedModel = null, now = new Date() } = {}) {
  if (!reservation) return;
  const ledger = ledgerFor(env);
  const known = Number.isFinite(actualUsd) && actualUsd >= 0;
  return serialize(async () => {
    const free = reservation.access === "FREE_PERMANENT" || reservation.access === "LOCAL";
    const unexpected = free && known && actualUsd > 0;
    if (violation || unexpected) {
      const reason = violation || "reported_cost_on_free_model";
      await ledger.put("budget:blocked:" + reservation.modelId, { reason, reportedUsd: known ? actualUsd : null, costKnown: known, reportedModel: typeof reportedModel === "string" ? reportedModel.slice(0, 120) : null, at: now.toISOString() });
      await log(ledger, now, { decision: "violation", reason: violation || "pricing_changed", model: reservation.modelId, reportedUsd: known ? actualUsd : null, costKnown: known });
    }
    if (!known) await log(ledger, now, { decision: "warning", reason: "cost_unverified", model: reservation.modelId, access: reservation.access });
    if (free) {
      if (unexpected) {
        for (const k of ["budget:day:" + reservation.day, "budget:month:" + reservation.month]) {
          const rec = (await ledger.get(k)) || { spentUsd: 0, requests: {}, providers: {} };
          rec.spentUsd = +(rec.spentUsd + actualUsd).toFixed(6);
          await ledger.put(k, rec);
        }
      }
      return;
    }
    if (known && actualUsd !== reservation.estimateUsd) {
      const delta = actualUsd - reservation.estimateUsd;
      for (const k of ["budget:day:" + reservation.day, "budget:month:" + reservation.month]) {
        const rec = (await ledger.get(k)) || { spentUsd: 0, requests: {}, providers: {} };
        rec.spentUsd = Math.max(0, +(rec.spentUsd + delta).toFixed(6));
        await ledger.put(k, rec);
      }
    }
  });
}

/** Secret-free snapshot for GET /api/v1/budget. */
export async function budgetStatus(env, { now = new Date() } = {}) {
  const cfg = budgetConfig(env);
  const ledger = ledgerFor(env);
  const day = (await ledger.get("budget:day:" + dayKey(now))) || { spentUsd: 0, requests: {}, providers: {} };
  const month = (await ledger.get("budget:month:" + monthKey(now))) || { spentUsd: 0 };
  const decisions = ((await ledger.get("budget:log:" + dayKey(now))) || []).slice(-25);
  return {
    policy: {
      monthlyBudgetEur: cfg.monthlyEur, dailyBudgetEur: cfg.dailyEur, autoTopup: cfg.autoTopup,
      paidEndpointsEnabled: cfg.paidEnabled, unknownPriceAllowed: false, promotionalEndpointsEnabled: cfg.promotionalEnabled,
      eurPerUsd: cfg.eurPerUsd, allowedByDefault: ["FREE_PERMANENT", "LOCAL"]
    },
    violations: ledger.durable ? cfg.violations : [...cfg.violations, "ledger_not_durable"],
    ledger: { durable: ledger.durable },
    today: { date: dayKey(now), spentUsd: day.spentUsd, requests: day.requests, providers: day.providers },
    month: { month: monthKey(now), spentUsd: month.spentUsd },
    recentDecisions: decisions
  };
}
