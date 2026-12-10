// Budget Guard hardening — conversion rate, conservative estimates, no silent overrun.
// Providers mocked; the ledger double is atomic (the prerequisite for any spend since V2).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { authorize, budgetConfig, budgetStatus, resetMemoryLedger } from "../cloudflare/omnia-budget.mjs";
import { completeAcross, requestModel } from "../cloudflare/omnia-provider.mjs";

beforeEach(() => resetMemoryLedger());

const atomic = () => { const m = new Map(); let lock = Promise.resolve(); return { atomic: true, m, transact(fn) { const run = lock.then(() => fn()); lock = run.catch(() => {}); return run; }, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const paid = (over = {}) => ({ id: "pm", modelId: "vendor/pm", classification: "abliterated", verification: { status: "verified", verifiedAt: "2026-12-01" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], access: "PAID", pricing: { inputUsdPerM: 1, outputUsdPerM: 1000 }, retries: 0, retryBaseMs: 1, ...over });
const ON = (extra = {}) => ({ OMNIA_PROVIDER_KEY_A: "k-123456789012", OMNIA_PAID_ENDPOINTS_ENABLED: "true", OMNIA_DAILY_BUDGET: "1", OMNIA_MONTHLY_BUDGET: "10", OMNIA_LEDGER: atomic(), ...extra });
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
const reply = (usage) => json({ model: "vendor/pm", choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage });
const spy = (impl) => { const f = async (...a) => { f.n++; return impl(...a); }; f.n = 0; return f; };

test("BG-1 · OMNIA_EUR_PER_USD cannot shrink spend: out-of-range values fall back to 1, and the effective rate is never below 1", async () => {
  for (const raw of ["0.000001", "0", "-1", "1e9", "abc"]) {
    const c = budgetConfig({ OMNIA_EUR_PER_USD: raw });
    assert.equal(c.eurPerUsd, 1, raw);
    if (raw !== "0") assert.ok(c.violations.includes("invalid_eur_per_usd"), raw);
  }
  assert.equal(budgetConfig({ OMNIA_EUR_PER_USD: "0.92" }).eurPerUsd, 1, "a real rate below 1 is not used to lower the measure of spend");
  assert.equal(budgetConfig({ OMNIA_EUR_PER_USD: "1.1" }).eurPerUsd, 1.1);
  const r = await authorize(ON({ OMNIA_EUR_PER_USD: "0.000001" }), paid(), { estimate: { maxTokens: 50_000 } }); // 50 USD
  assert.equal(r.ok, false);
  assert.equal(r.reason, "daily_budget_exhausted");
});

test("BG-2 · prompt estimate is an upper bound (UTF-8 bytes): a call that could exceed the cap is refused BEFORE the provider is contacted", async () => {
  const env = ON();
  const m = paid({ pricing: { inputUsdPerM: 500, outputUsdPerM: 0.000001 } });
  const fetchImpl = spy(async () => reply({ prompt_tokens: 2500, completion_tokens: 1 }));
  const r = await completeAcross(env, [m], { messages: [{ role: "user", content: "漢".repeat(1000) }], maxTokens: 1 }, { fetchImpl });
  assert.equal(fetchImpl.n, 0, "provider contacted although the worst case exceeds the daily cap");
  assert.equal(r.ok, false);
  assert.equal((await budgetStatus(env)).today.spentUsd, 0);
});

test("BG-2b · tool definitions sent with the request are part of the estimate", async () => {
  const env = ON();
  const m = paid({ pricing: { inputUsdPerM: 500, outputUsdPerM: 0.000001 }, toolCalling: true });
  const tools = [{ type: "function", function: { name: "t", description: "x".repeat(2500), parameters: { type: "object", properties: {} } } }];
  const fetchImpl = spy(async () => reply({ prompt_tokens: 3000, completion_tokens: 1 }));
  await completeAcross(env, [m], { messages: [{ role: "user", content: "hi" }], tools, maxTokens: 1 }, { fetchImpl });
  assert.equal(fetchImpl.n, 0, "tool schema bytes ignored by the estimate");
});

test("BG-2c · a paid request without a bounded max_tokens cannot be estimated and is refused", async () => {
  const fetchImpl = spy(async () => reply({ prompt_tokens: 1, completion_tokens: 1 }));
  for (const max of [undefined, 0, -5, "lots"]) {
    const r = await requestModel(ON(), paid(), { model: "vendor/pm", messages: [{ role: "user", content: "x" }], ...(max === undefined ? {} : { max_tokens: max }) }, { fetchImpl });
    assert.equal(r.ok, false, String(max));
    assert.equal(r.budget.reason, "cost_unestimable", String(max));
  }
  assert.equal(fetchImpl.n, 0);
});

test("BG-3 · no silent overrun: a real cost above the cap is recorded, journaled, flagged and stops further calls", async () => {
  const env = ON();
  const fetchImpl = spy(async () => reply({ prompt_tokens: 3, completion_tokens: 1, cost: 4.2 })); // provider bills more than the worst-case estimate
  const r = await completeAcross(env, [paid()], { messages: [{ role: "user", content: "x" }], maxTokens: 10 }, { fetchImpl });
  assert.equal(r.ok, true);
  const s = await budgetStatus(env);
  assert.equal(s.today.spentUsd, 4.2, "the real cost is recorded, not capped");
  assert.equal(s.overrun?.daily, true);
  assert.ok(s.recentDecisions.some((d) => d.decision === "violation" && d.reason === "budget_overrun"));
  resetMemoryLedger(); // the overrun must be visible from the durable ledger, not only this isolate
  const next = await authorize(env, paid(), { estimate: { maxTokens: 1 } });
  assert.equal(next.ok, false);
  assert.equal(next.reason, "budget_overrun");
});
