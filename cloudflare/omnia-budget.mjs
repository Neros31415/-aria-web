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
  // USD→EUR: accepted only in a plausible band [0.5, 2]; anything else is reported and replaced
  // by 1. The effective rate is never below 1, so the conversion can only over-estimate spend.
  const rateRaw = env.OMNIA_EUR_PER_USD;
  const rateOk = rate.valid && rate.value >= 0.5 && rate.value <= 2;
  if (rateRaw !== undefined && rateRaw !== null && rateRaw !== "" && !rateOk) violations.push("invalid_eur_per_usd");
  const unknownFlag = flag(env.OMNIA_UNKNOWN_PRICE_ALLOWED);
  if (unknownFlag) violations.push("unknown_price_flag_ignored");
  return {
    monthlyEur: monthly.value,
    dailyEur: daily.value,
    autoTopup,
    paidEnabled: flag(env.OMNIA_PAID_ENDPOINTS_ENABLED),
    promotionalEnabled: flag(env.OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED),
    unknownPriceAllowed: false, // an unpriced call cannot be budgeted: always refused
    // USD→EUR conversion used for budget checks (never below 1: over-estimates EUR spend).
    eurPerUsd: rateOk ? Math.max(1, rate.value) : 1,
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
  // An unbounded or invalid quantity cannot be budgeted (e.g. a request without max_tokens).
  if (![promptTokens, maxTokens, images, seconds].every((v) => Number.isFinite(v) && v >= 0)) return null;
  let usd = 0;
  if (Number.isFinite(p.inputUsdPerM)) usd += (promptTokens * p.inputUsdPerM) / 1e6;
  if (Number.isFinite(p.outputUsdPerM)) usd += (maxTokens * p.outputUsdPerM) / 1e6;
  if (Number.isFinite(p.perRequestUsd)) usd += p.perRequestUsd;
  if (Number.isFinite(p.perImageUsd)) usd += images * p.perImageUsd;
  if (Number.isFinite(p.perSecondUsd)) usd += seconds * p.perSecondUsd;
  return +usd.toFixed(6);
}

// ── Ledger ────────────────────────────────────────────────────────────────────
// Stores (never assumed atomic):
//   · Workers KV binding (OMNIA_LEDGER): durable but eventually consistent, last-write-wins,
//     1 write/s per key. Its read-modify-write cannot be made atomic across isolates, so it is
//     accepted for FREE / LOCAL calls only (estimate 0); any spend is refused (ledger_not_atomic).
//   · Atomic ledger: an OMNIA_LEDGER object that declares `atomic: true` AND provides
//     `transact(fn)`, running fn with exclusive access to the same store (what a Durable Object
//     fronting its transactional storage provides). No such binding exists yet (cycle B).
//   · Without a binding: a per-isolate memory ledger (not durable: spend refused too).
// Every store operation is bounded by OMNIA_LEDGER_TIMEOUT_MS (default 3000, 100–5000):
// a timed-out operation is a failure (its outcome is unknown, so the call is refused).
const memoryStore = new Map();
export const memoryLedger = {
  durable: false, atomic: false,
  async get(k) { const v = memoryStore.get(k); return v === undefined ? null : JSON.parse(v); },
  async put(k, v) { memoryStore.set(k, typeof v === "string" ? v : JSON.stringify(v)); }
};
// Fail-closed locks local to this isolate, used when the ledger could not record something it
// had to record (settlement, violation block). They are consulted before the store.
const localLocks = new Map(); // modelId → { reason, detail, at }
export function resetMemoryLedger() { memoryStore.clear(); minuteCounts.clear(); localLocks.clear(); chains = new WeakMap(); }

const ledgerTimeout = (env) => { const n = Number(env?.OMNIA_LEDGER_TIMEOUT_MS); return Number.isFinite(n) && n >= 100 ? Math.min(n, 5000) : 3000; };
function bounded(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ledger_timeout:" + what)), ms); });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function ledgerFor(env) {
  const kv = env?.OMNIA_LEDGER;
  const ms = ledgerTimeout(env);
  if (kv && typeof kv.get === "function" && typeof kv.put === "function") {
    // Ledger records expire after 40 days, except pricing blocks: those stay until a human removes them.
    const atomic = kv.atomic === true && typeof kv.transact === "function";
    return {
      store: kv, durable: true, atomic,
      get: (k) => bounded(kv.get(k, "json"), ms, "get"),
      put: (k, v) => bounded(kv.put(k, JSON.stringify(v), k.startsWith("budget:blocked:") ? {} : { expirationTtl: 40 * 86400 }), ms, "put"),
      transact: atomic ? (fn) => bounded(kv.transact(fn), ms * 4, "transact") : null
    };
  }
  return { store: memoryLedger, durable: false, atomic: false, get: memoryLedger.get, put: memoryLedger.put, transact: null };
}

// Read-modify-write is serialized PER STORE inside an isolate (a stuck store cannot block the
// others; the timeout bounds how long it can block its own queue). Across isolates only an
// atomic ledger's transact() gives exclusivity.
let chains = new WeakMap();
const serialize = (store, fn) => {
  const prev = chains.get(store) || Promise.resolve();
  const next = prev.then(fn, fn);
  chains.set(store, next.catch(() => {}));
  return next;
};
const minuteCounts = new Map();  // `${scope}:${minute}` → n (per isolate)

const dayKey = (d) => d.toISOString().slice(0, 10);
const monthKey = (d) => d.toISOString().slice(0, 7);
const scopeOf = (model, provider) => ({ model: model.id, provider: provider?.id || model.provider || null });

// Audit journal: best effort (it is not a control). A failed log write never refuses a call;
// control writes (counters, reservations, blocks) are mandatory.
async function log(ledger, now, entry) {
  try {
    const key = "budget:log:" + dayKey(now);
    const list = (await ledger.get(key)) || [];
    list.push({ at: now.toISOString(), ...entry });
    await ledger.put(key, list.slice(-MAX_LOG));
  } catch { /* journal only */ }
}

/**
 * Authorize one provider call. Returns { ok:true, reservation } or { ok:false, reason, issues }.
 * Never throws; any internal failure refuses the call (fail closed).
 */
export async function authorize(env, model, { provider, estimate = {}, now = new Date(), attempts = 1 } = {}) {
  const ledger = ledgerFor(env);
  const access = accessOf(model, provider);
  const scope = scopeOf(model, provider);
  const body = async () => {
    try {
      const deny = async (reason, extra = {}) => { await log(ledger, now, { decision: "deny", reason, access, ...scope, ...extra }); return { ok: false, reason, access, ...extra }; };
      const issues = policyIssues(model, env, provider, now);
      if (issues.length) return deny(issues[0], { issues });
      const lock = localLocks.get(model.id);
      if (lock) return deny(lock.reason, { detail: lock.detail });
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
      // Spend (PAID / TRIAL only — free classes estimate to 0).
      let usd = estimateCostUsd({ ...model, access }, estimate);
      if (usd === null) return deny("cost_unestimable");
      if (usd > 0) {
        if (!ledger.durable) return deny("ledger_unavailable");
        if (!ledger.atomic) return deny("ledger_not_atomic");
        const cfg = budgetConfig(env);
        // A recorded overrun stops every further spend for the period (until the period ends
        // or a human reviews it): it is never absorbed silently.
        if ((await ledger.get("budget:overrun:day:" + day))?.at || (await ledger.get("budget:overrun:month:" + month))?.at) return deny("budget_overrun");
        const monthRec = (await ledger.get("budget:month:" + month)) || { spentUsd: 0 };
        // The estimate is written now (inside the exclusive section), so a parallel call sees
        // it; settle() later replaces it with the real cost.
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
  };
  return serialize(ledger.store, () => (ledger.atomic ? ledger.transact(body) : body()).catch(() => ({ ok: false, reason: "budget_guard_error", access })));
}

/**
 * Settle a reservation with the actual cost. NEVER throws: returns { ok:true } or
 * { ok:false, reason } — on failure the model is locked in this isolate (fail closed).
 *   actualUsd  real cost (provider-reported or computed from a non-zero price); null = unknown.
 *              An unknown cost is journaled as such, never recorded as 0.
 *   violation  non-conformity of the response (e.g. model_identity_mismatch): the model is
 *              blocked durably, and its reported cost (if any) is still recorded.
 * A free/local model that reports a non-zero cost is blocked until a human re-verifies its pricing.
 */
export async function settle(env, reservation, { actualUsd = null, violation = null, reportedModel = null, now = new Date() } = {}) {
  if (!reservation) return { ok: true };
  const ledger = ledgerFor(env);
  const known = Number.isFinite(actualUsd) && actualUsd >= 0;
  const free = reservation.access === "FREE_PERMANENT" || reservation.access === "LOCAL";
  const unexpected = free && known && actualUsd > 0;
  // Locks are taken BEFORE any I/O: a violation blocks this isolate even if the store is down.
  if (violation || unexpected) localLocks.set(reservation.modelId, { reason: violation ? "model_blocked" : "pricing_changed", detail: violation || "reported_cost_on_free_model", at: now.toISOString() });
  const body = async () => {
    if (violation || unexpected) {
      const reason = violation || "reported_cost_on_free_model";
      await ledger.put("budget:blocked:" + reservation.modelId, { reason, reportedUsd: known ? actualUsd : null, costKnown: known, reportedModel: typeof reportedModel === "string" ? reportedModel.slice(0, 120) : null, at: now.toISOString() });
      await log(ledger, now, { decision: "violation", reason: violation || "pricing_changed", model: reservation.modelId, reportedUsd: known ? actualUsd : null, costKnown: known });
    }
    if (!known) await log(ledger, now, { decision: "warning", reason: "cost_unverified", model: reservation.modelId, access: reservation.access });
    const delta = free ? (unexpected ? actualUsd : 0) : known ? actualUsd - reservation.estimateUsd : 0;
    // Control writes (mandatory): the real cost delta, and the count of calls whose cost could
    // not be verified (an unknown cost is a spending fact, not a journal detail).
    const dayK = "budget:day:" + reservation.day;
    if (delta !== 0 || !known) {
      const rec = (await ledger.get(dayK)) || { spentUsd: 0, requests: {}, providers: {} };
      if (delta !== 0) rec.spentUsd = Math.max(0, +(rec.spentUsd + delta).toFixed(6));
      if (!known) { rec.unverified ||= {}; rec.unverified[reservation.modelId] = (rec.unverified[reservation.modelId] || 0) + 1; }
      await ledger.put(dayK, rec);
    }
    let daySpent = null, monthSpent = null;
    if (delta !== 0) {
      daySpent = (await ledger.get(dayK))?.spentUsd ?? null;
      const k = "budget:month:" + reservation.month;
      const rec = (await ledger.get(k)) || { spentUsd: 0 };
      rec.spentUsd = Math.max(0, +(rec.spentUsd + delta).toFixed(6));
      await ledger.put(k, rec);
      monthSpent = rec.spentUsd;
    }
    // No silent overrun: a real cost that crosses a cap is recorded as is, journaled as a
    // violation, flagged durably (stops further spend) and locks the model in this isolate.
    if (delta > 0) {
      const cfg = budgetConfig(env);
      const over = { daily: daySpent !== null && daySpent * cfg.eurPerUsd > cfg.dailyEur, monthly: monthSpent !== null && monthSpent * cfg.eurPerUsd > cfg.monthlyEur };
      if (over.daily || over.monthly) {
        // A more specific lock (identity / pricing violation) is never replaced.
        if (!localLocks.has(reservation.modelId)) localLocks.set(reservation.modelId, { reason: "budget_overrun", detail: over.monthly ? "monthly" : "daily", at: now.toISOString() });
        const flagRec = { at: now.toISOString(), model: reservation.modelId, daySpentUsd: daySpent, monthSpentUsd: monthSpent };
        if (over.daily) await ledger.put("budget:overrun:day:" + reservation.day, flagRec);
        if (over.monthly) await ledger.put("budget:overrun:month:" + reservation.month, flagRec);
        await log(ledger, now, { decision: "violation", reason: "budget_overrun", model: reservation.modelId, daily: over.daily, monthly: over.monthly, daySpentUsd: daySpent, monthSpentUsd: monthSpent });
      }
    }
    return { ok: true };
  };
  try {
    return await serialize(ledger.store, () => (ledger.atomic ? ledger.transact(body) : body()));
  } catch {
    if (!localLocks.has(reservation.modelId)) localLocks.set(reservation.modelId, { reason: "ledger_settle_failed", detail: violation || (unexpected ? "reported_cost_on_free_model" : "settlement_unrecorded"), at: now.toISOString() });
    return { ok: false, reason: "ledger_settle_failed" };
  }
}

/** Secret-free snapshot for GET /api/v1/budget. */
export async function budgetStatus(env, { now = new Date() } = {}) {
  const cfg = budgetConfig(env);
  const ledger = ledgerFor(env);
  const day = (await ledger.get("budget:day:" + dayKey(now))) || { spentUsd: 0, requests: {}, providers: {} };
  const month = (await ledger.get("budget:month:" + monthKey(now))) || { spentUsd: 0 };
  const decisions = ((await ledger.get("budget:log:" + dayKey(now))) || []).slice(-25);
  const overrun = { daily: !!(await ledger.get("budget:overrun:day:" + dayKey(now)))?.at, monthly: !!(await ledger.get("budget:overrun:month:" + monthKey(now)))?.at };
  return {
    policy: {
      monthlyBudgetEur: cfg.monthlyEur, dailyBudgetEur: cfg.dailyEur, autoTopup: cfg.autoTopup,
      paidEndpointsEnabled: cfg.paidEnabled, unknownPriceAllowed: false, promotionalEndpointsEnabled: cfg.promotionalEnabled,
      eurPerUsd: cfg.eurPerUsd, allowedByDefault: ["FREE_PERMANENT", "LOCAL"]
    },
    violations: [...cfg.violations, ...(ledger.durable ? [] : ["ledger_not_durable"]), ...(ledger.atomic ? [] : ["ledger_not_atomic"])],
    ledger: { durable: ledger.durable, atomic: ledger.atomic },
    locks: [...localLocks].map(([model, l]) => ({ model, reason: l.reason, detail: l.detail, at: l.at })),
    overrun,
    today: { date: dayKey(now), spentUsd: day.spentUsd, requests: day.requests, providers: day.providers, unverifiedCost: day.unverified || {} },
    month: { month: monthKey(now), spentUsd: month.spentUsd },
    recentDecisions: decisions
  };
}
