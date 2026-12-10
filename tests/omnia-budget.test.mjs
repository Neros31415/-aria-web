// Budget Guard — unit tests + integration tests on the real internal call paths
// (Worker routes, transport, agents loop, media). All providers are mocked: these
// tests prove the guard's behaviour, not any real provider.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { budgetConfig, policyIssues, authorize, settle, estimateCostUsd, budgetStatus, resetMemoryLedger, accessOf } from "../cloudflare/omnia-budget.mjs";
import { requestModel, completeAcross } from "../cloudflare/omnia-provider.mjs";
import { candidates, chatThroughRegistry, describeRegistry } from "../cloudflare/omnia-model-registry.mjs";
import { streamTurn } from "../cloudflare/omnia-intelligence.mjs";
import { callModel } from "../cloudflare/omnia-cognitive.mjs";
import { handleMedia } from "../cloudflare/omnia-media.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

beforeEach(() => resetMemoryLedger());

// Test double of an ATOMIC ledger (atomic + transact, as a Durable Object would provide): since V2,
// spend is refused on a plain KV binding (ledger_not_atomic — see omnia-v2-ledger.test.mjs).
const kv = () => { const m = new Map(); let lock = Promise.resolve(); return { atomic: true, transact(fn) { const run = lock.then(() => fn()); lock = run.catch(() => {}); return run; }, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const TODAY = new Date().toISOString().slice(0, 10);
const ZERO = { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: TODAY };
const PRICED = { inputUsdPerM: 1, outputUsdPerM: 2 };
const m = (over = {}) => ({ id: "m", modelId: "vendor/m", classification: "abliterated", verification: { status: "verified", verifiedAt: "2026-12-10" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], retryBaseMs: 1, ...over });
const free = (over) => m({ access: "FREE_PERMANENT", pricing: ZERO, ...over });
const paid = (over) => m({ id: "paid", modelId: "vendor/paid", access: "PAID", pricing: PRICED, ...over });
const reg = (models, extra = {}) => ({ OMNIA_PROVIDER_KEY_A: "secret-key-a", OMNIA_MODEL_REGISTRY: JSON.stringify({ models }), ...extra });
const okJson = (model) => new Response(JSON.stringify({ model, choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1 } }), { status: 200, headers: { "Content-Type": "application/json" } });
const spy = (impl = async (_u, init) => okJson(JSON.parse(init.body).model)) => { const calls = []; const f = async (u, init) => { calls.push(String(u)); return impl(u, init); }; f.calls = calls; return f; };
const PAID_ON = { OMNIA_PAID_ENDPOINTS_ENABLED: "true", OMNIA_DAILY_BUDGET: "1", OMNIA_MONTHLY_BUDGET: "10" };

// ── Unit ──────────────────────────────────────────────────────────────────────
test("default configuration is budget 0 €, no top-up, paid/unknown/promotional disabled", () => {
  const c = budgetConfig({});
  assert.deepEqual({ m: c.monthlyEur, d: c.dailyEur, t: c.autoTopup, p: c.paidEnabled, u: c.unknownPriceAllowed, pr: c.promotionalEnabled }, { m: 0, d: 0, t: false, p: false, u: false, pr: false });
  assert.deepEqual(c.violations, []);
  const bad = budgetConfig({ OMNIA_DAILY_BUDGET: "-3", OMNIA_MONTHLY_BUDGET: "beaucoup" });
  assert.equal(bad.dailyEur, 0); assert.equal(bad.monthlyEur, 0);
  assert.deepEqual(bad.violations.sort(), ["invalid_daily_budget", "invalid_monthly_budget"]);
});

test("permanent free endpoint is accepted", async () => {
  assert.deepEqual(policyIssues(free(), {}), []);
  const r = await authorize({}, free());
  assert.equal(r.ok, true);
  assert.equal(r.reservation.estimateUsd, 0);
});

test("paid endpoint is refused by default — a configured key is not a spending authorization", async () => {
  const r = await authorize({ OMNIA_PROVIDER_KEY_A: "k" }, paid());
  assert.equal(r.ok, false);
  assert.equal(r.reason, "paid_endpoints_disabled");
  assert.ok(r.issues.includes("budget_zero"));
});

test("promotional (trial) endpoint is refused unless explicitly enabled", async () => {
  assert.equal((await authorize({}, m({ access: "FREE_TRIAL", pricing: PRICED }))).reason, "promotional_endpoints_disabled");
  assert.deepEqual(policyIssues(m({ access: "FREE_TRIAL", pricing: PRICED }), { OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED: "true" }), []);
});

test("unknown price is refused; freeness is never inferred from a model name", async () => {
  const named = m({ modelId: "vendor/model:free", pricing: ZERO }); // no access class
  assert.equal(accessOf(named), "UNKNOWN");
  assert.equal((await authorize({}, named)).reason, "access_unknown");
  const flagged = await authorize({ OMNIA_UNKNOWN_PRICE_ALLOWED: "true" }, named);
  assert.equal(flagged.reason, "access_unknown", "the flag cannot unlock an unpriced call");
  assert.ok(budgetConfig({ OMNIA_UNKNOWN_PRICE_ALLOWED: "true" }).violations.includes("unknown_price_flag_ignored"));
  assert.equal(accessOf(m({ access: "GRATUIT" })), "UNKNOWN", "unrecognized class → UNKNOWN");
});

test("pricing errors: a free model must declare a zero price; paid models need a price", () => {
  assert.deepEqual(policyIssues(m({ access: "FREE_PERMANENT" }), {}), ["free_pricing_undeclared"]);
  assert.deepEqual(policyIssues(m({ access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0.1 } }), {}), ["free_pricing_inconsistent"]);
  assert.deepEqual(policyIssues(m({ access: "FREE_PERMANENT", pricing: { inputUsdPerM: "0", outputUsdPerM: 0 } }), {}), ["free_pricing_undeclared"]);
  assert.ok(policyIssues(m({ access: "PAID" }), PAID_ON).includes("pricing_unknown"));
  assert.equal(estimateCostUsd(m({ access: "PAID" }), { promptTokens: 10 }), null);
});

test("local inference only on loopback endpoints", () => {
  assert.deepEqual(policyIssues(m({ access: "LOCAL", endpoint: "http://localhost:11434/v1" }), {}), []);
  assert.deepEqual(policyIssues(m({ access: "LOCAL", endpoint: "https://gpu.example.com/v1" }), {}), ["local_endpoint_not_loopback"]);
});

test("automatic top-up is forbidden: reported, and it blocks paid/trial even when enabled", async () => {
  const env = { ...PAID_ON, OMNIA_AUTO_TOPUP: "true", OMNIA_LEDGER: kv() };
  assert.ok(budgetConfig(env).violations.includes("auto_topup_forbidden"));
  const r = await authorize(env, paid());
  assert.equal(r.ok, false);
  assert.ok(r.issues.includes("auto_topup_forbidden"));
  assert.ok(policyIssues(free(), {}, { id: "p", autoTopup: true }).includes("provider_auto_topup_enabled"));
});

test("daily budget exhausted", async () => {
  const env = { ...PAID_ON, OMNIA_DAILY_BUDGET: "0.002", OMNIA_LEDGER: kv() };
  const est = { promptTokens: 1000, maxTokens: 0 }; // 0.001 $ each
  assert.equal((await authorize(env, paid(), { estimate: est })).ok, true);
  assert.equal((await authorize(env, paid(), { estimate: est })).ok, true);
  const third = await authorize(env, paid(), { estimate: est });
  assert.equal(third.reason, "daily_budget_exhausted");
});

test("monthly budget exhausted (and spend carries over across days)", async () => {
  const env = { ...PAID_ON, OMNIA_DAILY_BUDGET: "1", OMNIA_MONTHLY_BUDGET: "0.0015", OMNIA_LEDGER: kv() };
  const est = { promptTokens: 1000 };
  assert.equal((await authorize(env, paid(), { estimate: est, now: new Date("2026-12-01T10:00:00Z") })).ok, true);
  const nextDay = await authorize(env, paid(), { estimate: est, now: new Date("2026-12-02T10:00:00Z") });
  assert.equal(nextDay.reason, "monthly_budget_exhausted");
});

test("paid calls need a durable ledger", async () => {
  assert.equal((await authorize(PAID_ON, paid(), { estimate: { promptTokens: 10 } })).reason, "ledger_unavailable");
});

test("parallel calls cannot overshoot the budget", async () => {
  const env = { ...PAID_ON, OMNIA_DAILY_BUDGET: "0.002", OMNIA_LEDGER: kv() };
  const results = await Promise.all(Array.from({ length: 8 }, () => authorize(env, paid(), { estimate: { promptTokens: 1000 } })));
  assert.equal(results.filter((r) => r.ok).length, 2);
  assert.ok(results.filter((r) => !r.ok).every((r) => r.reason === "daily_budget_exhausted"));
});

test("free-tier quotas: per model/day, per provider/day, per minute — parallel included", async () => {
  const quota = free({ limits: { requestsPerDay: 3 } });
  const res = await Promise.all(Array.from({ length: 5 }, () => authorize({}, quota)));
  assert.equal(res.filter((r) => r.ok).length, 3);
  assert.equal(res.find((r) => !r.ok).reason, "quota_exhausted_daily");
  resetMemoryLedger();
  const provider = { id: "or", limits: { requestsPerDay: 2 } };
  assert.equal((await authorize({}, free({ id: "x" }), { provider })).ok, true);
  assert.equal((await authorize({}, free({ id: "y" }), { provider })).ok, true);
  assert.equal((await authorize({}, free({ id: "z" }), { provider })).reason, "provider_quota_exhausted_daily");
  resetMemoryLedger();
  const rpm = free({ limits: { requestsPerMinute: 1 } });
  const now = new Date("2026-12-10T10:00:05Z");
  assert.equal((await authorize({}, rpm, { now })).ok, true);
  assert.equal((await authorize({}, rpm, { now })).reason, "quota_exhausted_minute");
});

test("tariff change: a free model that reports a cost is blocked until re-verified", async () => {
  const env = { OMNIA_LEDGER: kv() };
  const a = await authorize(env, free());
  await settle(env, a.reservation, { actualUsd: 0.0004 });
  const b = await authorize(env, free());
  assert.equal(b.reason, "pricing_changed");
  const status = await budgetStatus(env);
  assert.ok(status.recentDecisions.some((d) => d.decision === "violation" && d.reason === "pricing_changed"));
  assert.equal(status.today.spentUsd, 0.0004, "unexpected spend is recorded, not hidden");
});

test("settle replaces the paid estimate with the real cost", async () => {
  const env = { ...PAID_ON, OMNIA_LEDGER: kv() };
  const r = await authorize(env, paid(), { estimate: { promptTokens: 1000, maxTokens: 1000 } }); // 0.003 $
  assert.equal(r.reservation.estimateUsd, 0.003);
  await settle(env, r.reservation, { actualUsd: 0.001 });
  assert.equal((await budgetStatus(env)).today.spentUsd, 0.001);
});

// ── Integration: real internal call paths ─────────────────────────────────────
test("transport: requestModel refuses a paid model before any network call (direct call, registry bypassed)", async () => {
  const f = spy();
  const r = await requestModel(reg([]), paid(), { model: "vendor/paid", messages: [], max_tokens: 10 }, { fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "budget_refused");
  assert.equal(r.error.reason, "paid_endpoints_disabled");
  assert.equal(f.calls.length, 0);
  const c = await completeAcross(reg([]), [paid()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: f });
  assert.equal(c.ok, false);
  assert.equal(f.calls.length, 0);
});

test("registry: paid, trial and unknown models are never candidates; reasons are public", () => {
  const env = reg([free({ id: "f" }), paid(), m({ id: "t", access: "FREE_TRIAL", pricing: PRICED }), m({ id: "u" })]);
  assert.deepEqual(candidates(env).map((x) => x.id), ["f"]);
  const issues = Object.fromEntries(describeRegistry(env).models.map((x) => [x.id, x.issues]));
  assert.ok(issues.paid.includes("paid_endpoints_disabled"));
  assert.ok(issues.t.includes("promotional_endpoints_disabled"));
  assert.ok(issues.u.includes("access_unknown"));
  assert.equal(describeRegistry(env).models.find((x) => x.id === "f").access, "FREE_PERMANENT");
});

test("chat (non-stream), streaming, agents and media paths never reach a paid provider", async () => {
  const f = spy();
  const env = reg([paid({ toolCalling: true, modalities: ["text", "image-generation"] })]);
  assert.equal((await chatThroughRegistry(env, { messages: [{ role: "user", content: "x" }], fetchImpl: f })).ok, false);
  const text = await new Response(streamTurn(env, { messages: [{ role: "user", content: "x" }], fetchImpl: f })).text();
  assert.match(text, /event: error/);
  assert.equal((await callModel(env, { messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "calculate" } }], fetchImpl: f })).ok, false);
  const media = await handleMedia("image-generation", { prompt: "un phare" }, env, { fetchImpl: f });
  assert.equal(media.status, 503);
  // pinned requests too: explicit refusal, no call
  const pinned = await chatThroughRegistry(env, { requested: "paid", messages: [{ role: "user", content: "x" }], fetchImpl: f });
  assert.equal(pinned.error, "requested_model_unavailable");
  assert.ok(pinned.cause.includes("paid_endpoints_disabled"));
  assert.equal(f.calls.length, 0);
});

test("worker: /chat and /agent/run cannot reach a paid provider; /api/v1/budget reports the policy", async (t) => {
  const env = { ...reg([paid({ toolCalling: true })]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: kv(), OMNIA_RUN_SECRET: "s".repeat(40) };
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network must not be used"); });
  const post = (path, body) => new Request("https://w.test" + path, { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await worker.fetch(post("/chat", { messages: [{ role: "user", content: "x" }] }), env)).status, 503);
  assert.equal((await worker.fetch(post("/chat", { stream: true, messages: [{ role: "user", content: "x" }] }), env)).status, 503);
  const agent = await worker.fetch(post("/agent/run", { agent: "assistant", autonomy: 2, messages: [{ role: "user", content: "x" }] }), env);
  assert.match(await agent.text(), /no_compliant/);
  assert.equal(globalThis.fetch.mock.calls.length, 0);
  const unauth = await worker.fetch(new Request("https://w.test/api/v1/budget"), env);
  assert.equal(unauth.status, 401);
  const b = await (await worker.fetch(new Request("https://w.test/api/v1/budget", { headers: { Authorization: "Bearer t" } }), env)).json();
  assert.deepEqual({ m: b.policy.monthlyBudgetEur, d: b.policy.dailyBudgetEur, t: b.policy.autoTopup, p: b.policy.paidEndpointsEnabled }, { m: 0, d: 0, t: false, p: false });
  assert.doesNotMatch(JSON.stringify(b), /secret-key-a/);
});

test("free model through the worker: allowed, decision journaled, key never exposed", async (t) => {
  const env = { ...reg([free({ id: "f", modelId: "vendor/f" })]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: kv() };
  t.mock.method(globalThis, "fetch", async (_u, init) => okJson(JSON.parse(init.body).model));
  const res = await worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "Bonjour" }] }) }), env);
  assert.equal(res.status, 200);
  const b = await budgetStatus(env);
  assert.ok(b.recentDecisions.some((d) => d.decision === "allow" && d.model === "f" && d.access === "FREE_PERMANENT"));
  assert.doesNotMatch(JSON.stringify(b), /secret-key-a|Bonjour/, "no secret and no prompt content in the budget journal");
});

test("provider unavailable: free model failing upstream yields an explicit error, nothing silently substituted", async () => {
  const f = spy(async () => new Response("", { status: 503 }));
  const r = await chatThroughRegistry(reg([free({ id: "f" })]), { messages: [{ role: "user", content: "x" }], fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.error, "compliant_models_unavailable");
  assert.equal(f.calls.length, 3, "1 attempt + 2 retries on the same model");
  const day = (await budgetStatus({})).today;
  assert.equal(day.requests.f, 3, "every HTTP attempt counts against free-tier quotas");
});

// ── Final audit (cycle A) — regressions for the five confirmed issues ───────────
test("P1 · a pricing block is permanent (no TTL) and survives a restart", async () => {
  const opts = new Map();
  const store = kv(); const put = store.put; store.put = async (k, v, o) => { opts.set(k, o); return put(k, v, o); };
  const env = { OMNIA_LEDGER: store };
  const a = await authorize(env, free());
  await settle(env, a.reservation, { actualUsd: 0.01 });
  assert.deepEqual(opts.get("budget:blocked:m"), {}, "no expirationTtl on blocks");
  assert.ok(opts.get("budget:day:" + new Date().toISOString().slice(0, 10)).expirationTtl > 0, "ordinary records still expire");
  resetMemoryLedger(); // isolate lost
  assert.equal((await authorize(env, free())).reason, "pricing_changed");
});

test("P2 · every retry of a paid call is re-authorized and budgeted; free retries count against quotas", async () => {
  const env = { OMNIA_PROVIDER_KEY_A: "k", ...PAID_ON, OMNIA_DAILY_BUDGET: "0.25", OMNIA_LEDGER: kv() };
  let n = 0;
  const f = async () => { n++; return new Response("", { status: 502 }); };
  const r = await requestModel(env, paid({ pricing: { inputUsdPerM: 0, outputUsdPerM: 1000 }, retries: 4 }), { model: "vendor/paid", messages: [], max_tokens: 100 }, { fetchImpl: f }); // 0.1 $ per attempt
  assert.equal(n, 2, "the third attempt would exceed the daily budget: it is not sent");
  assert.equal(r.error.reason, "daily_budget_exhausted");
  assert.equal((await budgetStatus(env)).today.spentUsd, 0.2, "each sent attempt is accounted");
  resetMemoryLedger();
  let m2 = 0;
  const r2 = await requestModel({ OMNIA_PROVIDER_KEY_A: "k" }, free({ limits: { requestsPerDay: 2 }, retries: 4 }), { model: "vendor/m", messages: [], max_tokens: 10 }, { fetchImpl: async () => { m2++; return new Response("", { status: 503 }); } });
  assert.equal(m2, 2);
  assert.equal(r2.error.reason, "quota_exhausted_daily");
});

test("P3 · a promotional (trial) endpoint must declare its real price; with budget 0 it stays refused", async () => {
  const promo = { OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED: "true" };
  assert.ok(policyIssues(m({ access: "FREE_TRIAL", pricing: ZERO }), promo).includes("trial_price_undeclared"));
  assert.equal((await authorize(promo, m({ access: "FREE_TRIAL", pricing: ZERO }))).reason, "trial_price_undeclared");
  const priced = await authorize({ ...promo, OMNIA_LEDGER: kv() }, m({ access: "FREE_TRIAL", pricing: PRICED }), { estimate: { promptTokens: 100 } });
  assert.equal(priced.reason, "daily_budget_exhausted", "trial credits do not bypass the 0 € budget");
});

test("P4 · a free price declaration must be dated and recent", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const at = (checkedAt) => policyIssues(m({ access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, ...(checkedAt ? { checkedAt } : {}) } }), {}, null, now);
  assert.deepEqual(at(null), ["free_pricing_unchecked"]);
  assert.deepEqual(at("2026-12-01"), []);
  assert.deepEqual(at("2026-11-01"), ["free_pricing_stale"]);
  assert.deepEqual(at("2027-06-01"), ["free_pricing_unchecked"], "a future date is not a check");
  assert.deepEqual(at("hier"), ["free_pricing_unchecked"]);
  assert.deepEqual(policyIssues(m({ access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: "2026-11-01" } }), { OMNIA_FREE_PRICING_MAX_AGE_DAYS: "60" }, null, now), []);
  assert.deepEqual(policyIssues(m({ access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: "2026-08-01" } }), { OMNIA_FREE_PRICING_MAX_AGE_DAYS: "999" }, null, now), ["free_pricing_stale"], "max age is capped at 90 days");
});

test("P5 · restart: with OMNIA_LEDGER, spend, quotas and blocks persist; without it the status says so", async () => {
  const store = kv();
  const env = { ...PAID_ON, OMNIA_LEDGER: store };
  await authorize(env, paid(), { estimate: { promptTokens: 1000 } });
  await authorize(env, free({ id: "q", limits: { requestsPerDay: 1 } }));
  resetMemoryLedger(); // new isolate, same KV
  const s = await budgetStatus(env);
  assert.equal(s.today.spentUsd, 0.001);
  assert.equal(s.ledger.durable, true);
  assert.ok(!s.violations.includes("ledger_not_durable"));
  assert.equal((await authorize(env, free({ id: "q", limits: { requestsPerDay: 1 } }))).reason, "quota_exhausted_daily");
  assert.ok((await budgetStatus({})).violations.includes("ledger_not_durable"));
});

// ── E1 — real cost read before rejecting a wrong identity; unknown cost never 0 ─────
const idModel = (over) => free({ id: "fm", modelId: "vendor/fm:free", requireIdentity: true, retries: 0, ...over });
const respond = (body, status = 200) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const reply1 = (model, usage) => ({ ...(model === undefined ? {} : { model }), choices: [{ message: { role: "assistant", content: "ok" } }], ...(usage ? { usage } : {}) });

test("E1 · wrong identity with a positive reported cost: cost recorded (day + month), model blocked durably", async () => {
  const env = { OMNIA_PROVIDER_KEY_A: "k", OMNIA_LEDGER: kv() };
  const r = await completeAcross(env, [idModel()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: respond(reply1("vendor/other-paid", { prompt_tokens: 5, completion_tokens: 1, cost: 0.42 })) });
  assert.equal(r.ok, false);
  assert.equal(r.lastError, "model_identity_mismatch");
  assert.deepEqual(r.attempts.at(-1), { id: "fm", status: "model_identity_mismatch", reported: "vendor/other-paid", reportedCostUsd: 0.42, ledger: "recorded" });
  const s = await budgetStatus(env);
  assert.equal(s.today.spentUsd, 0.42);
  assert.equal(s.month.spentUsd, 0.42);
  assert.ok(s.recentDecisions.some((d) => d.decision === "violation" && d.reason === "model_identity_mismatch" && d.reportedUsd === 0.42 && d.costKnown === true));
  const next = await authorize(env, idModel());
  assert.deepEqual({ ok: next.ok, reason: next.reason, detail: next.detail }, { ok: false, reason: "model_blocked", detail: "model_identity_mismatch" });
  resetMemoryLedger(); // restart: the block lives in the durable ledger
  assert.equal((await authorize(env, idModel())).reason, "model_blocked");
});

test("E1 · wrong or missing identity without a reported cost: blocked, cost stays UNKNOWN (not 0)", async () => {
  for (const model of ["vendor/other", undefined]) {
    resetMemoryLedger(); // each case is a separate deployment (fail-closed locks are per isolate)
    const env = { OMNIA_PROVIDER_KEY_A: "k", OMNIA_LEDGER: kv() };
    await completeAcross(env, [idModel()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: respond(reply1(model, { prompt_tokens: 5, completion_tokens: 1 })) });
    const s = await budgetStatus(env);
    const v = s.recentDecisions.find((d) => d.decision === "violation");
    assert.equal(v.reason, model ? "model_identity_mismatch" : "model_identity_missing");
    assert.deepEqual({ reportedUsd: v.reportedUsd, costKnown: v.costKnown }, { reportedUsd: null, costKnown: false });
    assert.ok(s.recentDecisions.some((d) => d.decision === "warning" && d.reason === "cost_unverified"));
    assert.equal((await authorize(env, idModel())).reason, "model_blocked");
  }
});

test("E1 · wrong identity on a paid model (test-only opt-in): estimate replaced by the real cost, model blocked", async () => {
  const env = { OMNIA_PROVIDER_KEY_A: "k", ...PAID_ON, OMNIA_LEDGER: kv() };
  await completeAcross(env, [paid({ requireIdentity: true, retries: 0 })], { messages: [{ role: "user", content: "x" }], maxTokens: 10 }, { fetchImpl: respond(reply1("vendor/other", { prompt_tokens: 5, completion_tokens: 1, cost: 0.05 })) });
  assert.equal((await budgetStatus(env)).today.spentUsd, 0.05);
  assert.equal((await authorize(env, paid())).reason, "model_blocked");
});

test("E1 · correct identity: no reported cost on a free model → costUsd null + 'cost_unverified'; reported 0 → clean", async () => {
  const env = { OMNIA_PROVIDER_KEY_A: "k", OMNIA_LEDGER: kv() };
  const unknown = await completeAcross(env, [idModel()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: respond(reply1("vendor/fm:free", { prompt_tokens: 5, completion_tokens: 1 })) });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.parsed.costUsd, null, "an unknown cost is never reported as 0");
  assert.ok((await budgetStatus(env)).recentDecisions.some((d) => d.reason === "cost_unverified"));
  assert.equal((await authorize(env, idModel())).ok, true, "unknown cost alone does not block");
  const env2 = { OMNIA_PROVIDER_KEY_A: "k", OMNIA_LEDGER: kv() };
  const zero = await completeAcross(env2, [idModel()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: respond(reply1("vendor/fm:free", { prompt_tokens: 5, completion_tokens: 1, cost: 0 })) });
  assert.equal(zero.parsed.costUsd, 0);
  const s2 = await budgetStatus(env2);
  assert.ok(!s2.recentDecisions.some((d) => d.decision === "warning" || d.decision === "violation"));
});

test("E1 · empty response carrying a cost on a free model → cost recorded and pricing block", async () => {
  const env = { OMNIA_PROVIDER_KEY_A: "k", OMNIA_LEDGER: kv() };
  const r = await completeAcross(env, [idModel()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: respond({ model: "vendor/fm:free", choices: [], usage: { cost: 0.1 } }) });
  assert.equal(r.lastError, "empty_response");
  assert.equal((await budgetStatus(env)).today.spentUsd, 0.1);
  assert.equal((await authorize(env, idModel())).reason, "pricing_changed");
});

test("E1 · invalid JSON and network errors: no exception, no fake 0, no block", async () => {
  for (const fetchImpl of [respond("<html>pas du json"), async () => { throw new TypeError("fetch failed"); }]) {
    const env = { OMNIA_PROVIDER_KEY_A: "k", OMNIA_LEDGER: kv() };
    const r = await completeAcross(env, [idModel()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl });
    assert.equal(r.ok, false);
    const s = await budgetStatus(env);
    assert.equal(s.today.spentUsd, 0);
    assert.ok(!s.recentDecisions.some((d) => d.decision === "violation"));
    assert.equal((await authorize(env, idModel())).ok, true);
  }
});

test("E1 · through the Worker: a wrong-identity answer blocks the model for the next requests (no second provider call)", async (t) => {
  const env = { ...reg([idModel({ id: "fm" })]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: kv(), OMNIA_LEDGER: kv() };
  t.mock.method(globalThis, "fetch", respond(reply1("vendor/impostor", { prompt_tokens: 5, completion_tokens: 1, cost: 0.2 })));
  const ask = () => worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }) }), env);
  assert.equal((await ask()).status, 502);
  assert.equal(globalThis.fetch.mock.calls.length, 1);
  const second = await ask();
  assert.equal(second.status, 502);
  assert.match(await second.text(), /budget_refused/);
  assert.equal(globalThis.fetch.mock.calls.length, 1, "the blocked model was not called again");
  assert.equal((await budgetStatus(env)).today.spentUsd, 0.2);
});
