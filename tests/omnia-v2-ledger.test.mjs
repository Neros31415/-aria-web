// V2 / V4 — ledger integrity under concurrency and KV failures (adversarial, providers mocked).
// KV is eventually consistent, non-atomic, and limited to 1 write/s per key (Cloudflare docs):
// these tests never assume a KV operation is atomic.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { authorize, settle, budgetStatus, resetMemoryLedger } from "../cloudflare/omnia-budget.mjs";
import { completeAcross } from "../cloudflare/omnia-provider.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

beforeEach(() => resetMemoryLedger());

const TODAY = new Date().toISOString().slice(0, 10);
const ZERO = { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: TODAY };
/** KV fake with latency and failure injection. */
const kv = ({ delay = 0 } = {}) => {
  const m = new Map();
  const s = {
    m, failPuts: null, hang: false,
    async get(k, t) { if (s.hang) return new Promise(() => {}); if (delay) await new Promise((r) => setTimeout(r, delay)); const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; },
    async put(k, v) { if (delay) await new Promise((r) => setTimeout(r, delay)); if (s.failPuts && s.failPuts(k)) throw new Error("KV PUT failed: 429 Too Many Requests"); m.set(k, v); }
  };
  return s;
};
/** Test double of an atomic ledger (what a Durable Object fronting transactional storage provides). */
const atomicLedger = ({ delay = 5 } = {}) => {
  const store = kv({ delay });
  let lock = Promise.resolve();
  return { atomic: true, get: store.get, put: store.put, transact(fn) { const run = lock.then(() => fn()); lock = run.catch(() => {}); return run; }, store };
};
const model = (over = {}) => ({ id: "fm", modelId: "vendor/fm", classification: "abliterated", verification: { status: "verified", verifiedAt: "2026-12-01" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], access: "FREE_PERMANENT", pricing: ZERO, requireIdentity: true, retries: 0, retryBaseMs: 1, ...over });
const paid = (over = {}) => model({ id: "pm", modelId: "vendor/pm", access: "PAID", pricing: { inputUsdPerM: 1, outputUsdPerM: 1000 }, ...over });
const PAID_ON = { OMNIA_PAID_ENDPOINTS_ENABLED: "true", OMNIA_DAILY_BUDGET: "1", OMNIA_MONTHLY_BUDGET: "10" };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const reply = (m, usage = { prompt_tokens: 3, completion_tokens: 1 }) => json({ model: m, choices: [{ message: { role: "assistant", content: "{\"reply\":\"ok\",\"action\":\"none\",\"scene\":\"none\"}" }, finish_reason: "stop" }], usage });
const withTimeout = (p, ms) => Promise.race([p.then((v) => ({ done: true, v })), new Promise((r) => setTimeout(() => r({ done: false }), ms))]);

// ── (b) no paid call without an atomic ledger ───────────────────────────────
test("V2-1 · two isolates sharing a KV ledger cannot both authorize a spend: paid calls need an atomic ledger", async () => {
  const A = await import("../cloudflare/omnia-budget.mjs?isolate=A");
  const B = await import("../cloudflare/omnia-budget.mjs?isolate=B");
  const env = { OMNIA_LEDGER: kv({ delay: 5 }), ...PAID_ON };
  const [a, b] = await Promise.all([A.authorize(env, paid(), { estimate: { maxTokens: 600 } }), B.authorize(env, paid(), { estimate: { maxTokens: 600 } })]);
  assert.ok(!(a.ok && b.ok), "double authorization on a non-atomic ledger");
  assert.equal(a.reason, "ledger_not_atomic");
  assert.equal(b.reason, "ledger_not_atomic");
});

test("V2-1b · with an atomic ledger shared by two isolates, exactly one of two competing 0.6 USD calls fits in 1 €", async () => {
  const A = await import("../cloudflare/omnia-budget.mjs?isolate=A2");
  const B = await import("../cloudflare/omnia-budget.mjs?isolate=B2");
  const env = { OMNIA_LEDGER: atomicLedger(), ...PAID_ON };
  const r = await Promise.all([A.authorize(env, paid(), { estimate: { maxTokens: 600 } }), B.authorize(env, paid(), { estimate: { maxTokens: 600 } })]);
  assert.equal(r.filter((x) => x.ok).length, 1);
  assert.equal(r.find((x) => !x.ok).reason, "daily_budget_exhausted");
  assert.equal((await budgetStatus(env)).today.spentUsd, 0.6);
});

test("V2-1c · a KV binding cannot claim atomicity by itself: an 'atomic' flag without a transact() primitive is refused", async () => {
  const fake = kv(); fake.atomic = true;
  assert.equal((await authorize({ OMNIA_LEDGER: fake, ...PAID_ON }, paid(), { estimate: { maxTokens: 10 } })).reason, "ledger_not_atomic");
});

test("V2-1d · free calls (estimate 0) still work on a plain KV ledger", async () => {
  assert.equal((await authorize({ OMNIA_LEDGER: kv() }, model())).ok, true);
});

// ── provider answered, recording fails ──────────────────────────────────────
test("V2-2 · provider answered, cost recording fails → no exception, result flagged, model locked in this isolate", async () => {
  const ledger = kv();
  const env = { OMNIA_PROVIDER_KEY_A: "k-123456789012", OMNIA_LEDGER: ledger };
  const fetchImpl = async () => { ledger.failPuts = () => true; return reply("vendor/fm"); };
  const r = await completeAcross(env, [model()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl });
  assert.equal(r.ok, true, "the already-produced answer is delivered");
  assert.equal(r.ledger, "unrecorded");
  ledger.failPuts = null;
  const next = await authorize(env, model());
  assert.equal(next.ok, false, "fail closed after an unrecorded settlement");
  assert.equal(next.reason, "ledger_settle_failed");
  assert.ok((await budgetStatus(env)).locks.some((l) => l.model === "fm"));
});

test("V2-2b · settle() never throws, whatever the store does", async () => {
  const ledger = kv(); ledger.failPuts = () => true;
  const reservation = { id: "r", modelId: "fm", access: "FREE_PERMANENT", estimateUsd: 0, day: TODAY, month: TODAY.slice(0, 7) };
  const out = await settle({ OMNIA_LEDGER: ledger }, reservation, { actualUsd: 0.5, violation: "model_identity_mismatch" });
  assert.equal(out.ok, false);
  const throwing = { async get() { throw new Error("boom"); }, async put() { throw new Error("boom"); } };
  assert.equal((await settle({ OMNIA_LEDGER: throwing }, reservation, { actualUsd: null })).ok, false);
});

test("V2-2c · through the Worker: recording failure does not turn into a 500, and the next request is refused", async (t) => {
  const ledger = kv();
  const env = { OMNIA_PROVIDER_KEY_A: "k-123456789012", OMNIA_MODEL_REGISTRY: JSON.stringify({ models: [model()] }), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: kv(), OMNIA_LEDGER: ledger };
  t.mock.method(globalThis, "fetch", async () => { ledger.failPuts = (k) => k.startsWith("budget:"); return reply("vendor/fm"); });
  const ask = () => worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }) }), env);
  const first = await ask();
  assert.equal(first.status, 200);
  ledger.failPuts = null;
  const second = await ask();
  assert.equal(second.status, 502);
  assert.match(await second.text(), /budget_refused/);
  assert.equal(globalThis.fetch.mock.calls.length, 1, "no provider call while the ledger is inconsistent");
});

test("V2-3 · identity violation whose durable block cannot be written still blocks the model (fail closed)", async () => {
  const ledger = kv();
  const env = { OMNIA_PROVIDER_KEY_A: "k-123456789012", OMNIA_LEDGER: ledger };
  const fetchImpl = async () => { ledger.failPuts = () => true; return reply("vendor/impostor", { prompt_tokens: 3, completion_tokens: 1, cost: 0.2 }); };
  const r = await completeAcross(env, [model()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl });
  assert.equal(r.ok, false);
  ledger.failPuts = null;
  const next = await authorize(env, model());
  assert.equal(next.ok, false);
  assert.equal(next.reason, "model_blocked");
});

test("V2-5 · a failing audit-log write alone does not refuse a call; a failing control write does", async () => {
  const ledger = kv();
  ledger.failPuts = (k) => k.startsWith("budget:log:");
  assert.equal((await authorize({ OMNIA_LEDGER: ledger }, model())).ok, true);
  ledger.failPuts = (k) => k.startsWith("budget:day:");
  const r = await authorize({ OMNIA_LEDGER: ledger }, model());
  assert.equal(r.ok, false);
  assert.equal(r.reason, "budget_guard_error");
});

// ── KV timeouts ─────────────────────────────────────────────────────────────
test("V2-6 · a hanging KV read is bounded by a timeout and refuses the call (fail closed)", async () => {
  const ledger = kv(); ledger.hang = true;
  const r = await withTimeout(authorize({ OMNIA_LEDGER: ledger, OMNIA_LEDGER_TIMEOUT_MS: "150" }, model()), 2000);
  assert.ok(r.done, "authorize did not return");
  assert.equal(r.v.ok, false);
  assert.equal(r.v.reason, "budget_guard_error");
});

test("V2-6b · the ledger timeout is bounded (an absurd value cannot disable it)", async () => {
  const ledger = kv(); ledger.hang = true;
  const r = await withTimeout(authorize({ OMNIA_LEDGER: ledger, OMNIA_LEDGER_TIMEOUT_MS: "999999999" }, model()), 6000);
  assert.ok(r.done, "timeout not capped");
});

// Kept last: before the fix it freezes every later test of this file.
test("V2-4 · a hanging KV on one ledger does not freeze authorizations on another ledger", async () => {
  const bad = kv(); bad.hang = true;
  authorize({ OMNIA_LEDGER: bad, OMNIA_LEDGER_TIMEOUT_MS: "5000" }, model());
  const other = await withTimeout(authorize({}, model({ id: "other" })), 1000);
  assert.ok(other.done, "healthy ledger blocked behind a hung KV call");
  assert.equal(other.v.ok, true);
});
