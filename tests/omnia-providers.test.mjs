// Provider Manager, OpenRouter adapter (prepared, not connected), simulation mode and
// /api/v1 routes. Every provider response here is MOCKED or SIMULATED — none of these
// tests proves a real connection.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerProvider, getCapabilities, discoverModels, comparePricing, getAvailability, validateIdentity, executeRequest, executeStream, executeToolCall, listProviders, getPricing, simulatorFetch } from "../cloudflare/omnia-providers.mjs";
import { loadRegistry, candidates, describeRegistry } from "../cloudflare/omnia-model-registry.mjs";
import { resetMemoryLedger } from "../cloudflare/omnia-budget.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

beforeEach(() => resetMemoryLedger());
const OR_ID = "cognitivecomputations/dolphin-mistral-24b-venice-edition:free";
const REGISTRY = (over = {}) => ({
  defaults: { text: "or-venice-uncensored" },
  providers: [
    { id: "openrouter", name: "OpenRouter", adapter: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_OPENROUTER", access: "PAID", limits: { requestsPerDay: 50, requestsPerMinute: 20 }, ...(over.openrouter || {}) },
    { id: "unlid", name: "Unlid", endpoint: "https://api.unlid.ai/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_UNLID", access: "PAID", enabled: false }
  ],
  models: [
    { id: "or-venice-uncensored", provider: "openrouter", modelId: OR_ID, classification: "uncensored", access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) }, modalities: ["text"], verification: { status: "verified", verifiedAt: "2026-12-10" }, requireIdentity: true, retries: 0, ...(over.model || {}) },
    { id: "unlid-dsv41-flash-abl", provider: "unlid", modelId: "deepseek-v4.1-flash-abliterated", classification: "abliterated", pricing: { inputUsdPerM: 0.13, outputUsdPerM: 0.48 }, modalities: ["text"], toolCalling: true, verification: { status: "verified", verifiedAt: "2026-12-09" } }
  ]
});
const envOf = (over = {}, extra = {}) => ({ OMNIA_MODEL_REGISTRY: JSON.stringify(REGISTRY(over)), ...extra });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("registerProvider validates adapter, endpoint and key name; OpenRouter gets its default endpoint", () => {
  assert.throws(() => registerProvider({ id: "x", adapter: "magic" }), /adapter_unknown/);
  assert.throws(() => registerProvider({ id: "x", endpoint: "http://10.0.0.1/v1" }), /endpoint_invalid/, "SSRF: no plain-http non-loopback endpoints");
  assert.throws(() => registerProvider({ id: "x", apiKeySecret: "OPENAI_API_KEY" }), /key_name_invalid/);
  const p = registerProvider({ id: "or", adapter: "openrouter", access: "FREE_PERMANENT" });
  assert.equal(p.endpoint, "https://openrouter.ai/api/v1");
  assert.equal(registerProvider({ id: "y", access: "free" }).access, "UNKNOWN");
});

test("registry: models inherit provider transport; disabled provider (Unlid) makes its models unroutable", () => {
  const env = envOf({}, { OMNIA_PROVIDER_KEY_OPENROUTER: "k-or", OMNIA_PROVIDER_KEY_UNLID: "k-ul" });
  const { models, providers, errors } = loadRegistry(env);
  assert.deepEqual(errors, []);
  assert.equal(providers.length, 2);
  const or = models.find((m) => m.id === "or-venice-uncensored");
  assert.equal(or.endpoint, "https://openrouter.ai/api/v1");
  assert.equal(or.apiKeySecret, "OMNIA_PROVIDER_KEY_OPENROUTER");
  assert.deepEqual(candidates(env).map((m) => m.id), ["or-venice-uncensored"]);
  const unlid = describeRegistry(env).models.find((m) => m.id === "unlid-dsv41-flash-abl");
  assert.equal(unlid.access, "PAID", "inherits the provider class");
  assert.ok(unlid.issues.includes("provider_disabled"));
  assert.ok(unlid.issues.includes("paid_endpoints_disabled"));
  assert.equal(getPricing(or).access, "FREE_PERMANENT");
});

test("capabilities are declared per adapter, never assumed", () => {
  assert.deepEqual(getCapabilities({ adapter: "openrouter" }), { chat: true, stream: true, tools: true, structuredOutput: true, discovery: true, credits: true, images: false, video: false });
  assert.equal(getCapabilities({ adapter: "openai-compatible" }).credits, false);
  assert.equal(getCapabilities({ adapter: "openai-compatible" }).images, false);
});

test("discovery parses OpenRouter per-token prices and detects tariff changes [MOCKED]", async () => {
  const fetchImpl = async (url) => { assert.equal(String(url), "https://openrouter.ai/api/v1/models"); return json({ data: [{ id: OR_ID, name: "Venice: Uncensored (free)", context_length: 32768, pricing: { prompt: "0", completion: "0" }, supported_parameters: ["max_tokens", "temperature"] }, { id: "x/paid", pricing: { prompt: "0.0000002", completion: "0.0000009" } }] }); };
  const provider = registerProvider({ id: "or", adapter: "openrouter", access: "PAID" });
  const d = await discoverModels(provider, {}, { fetchImpl });
  assert.equal(d.ok, true);
  const venice = d.models.find((m) => m.id === OR_ID);
  assert.deepEqual(venice.pricing, { inputUsdPerM: 0, outputUsdPerM: 0 });
  assert.equal(venice.supportsTools, false);
  assert.deepEqual(d.models.find((m) => m.id === "x/paid").pricing, { inputUsdPerM: 0.2, outputUsdPerM: 0.9 });
  const cmp = comparePricing([{ id: "a", modelId: OR_ID, pricing: { inputUsdPerM: 0, outputUsdPerM: 0 } }, { id: "b", modelId: "x/paid", pricing: { inputUsdPerM: 0, outputUsdPerM: 0 } }, { id: "c", modelId: "gone" }], d.models);
  assert.deepEqual(cmp.map((c) => c.status), ["match", "pricing_changed", "not_listed"]);
});

test("availability: not configured / configured / authenticated with credits [MOCKED] / simulated (no network)", async () => {
  const { providers, models } = loadRegistry(envOf());
  const or = providers.find((p) => p.id === "openrouter");
  assert.equal((await getAvailability(or, {})).connection, "not_configured");
  assert.equal((await getAvailability(or, { OMNIA_PROVIDER_KEY_OPENROUTER: "k" })).connection, "configured_not_tested");
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([String(url), init.headers.Authorization]); return String(url).endsWith("/key") ? json({ data: { limit: null, usage: 0, is_free_tier: true } }) : json({ data: [{ id: OR_ID, pricing: { prompt: "0", completion: "0" } }] }); };
  const live = await getAvailability(or, { OMNIA_PROVIDER_KEY_OPENROUTER: "k" }, { fetchImpl, live: true, models: models.filter((m) => m.provider === "openrouter") });
  assert.equal(live.connection, "authenticated");
  assert.deepEqual(live.credits, { limitUsd: null, usageUsd: 0, limitRemainingUsd: null, isFreeTier: true });
  assert.equal(live.pricing[0].status, "match");
  assert.deepEqual(seen.map((s) => s[0]), ["https://openrouter.ai/api/v1/models", "https://openrouter.ai/api/v1/key"], "metadata endpoints only, no inference");
  let called = false;
  const sim = await getAvailability(or, { OMNIA_SIMULATION: "true" }, { fetchImpl: async () => { called = true; }, live: true });
  assert.equal(sim.connection, "simulated");
  assert.equal(called, false);
});

test("identity is validated strictly against the exact OpenRouter id", () => {
  const model = { modelId: OR_ID, requireIdentity: true };
  assert.equal(validateIdentity(OR_ID, model).ok, true);
  assert.equal(validateIdentity("cognitivecomputations/dolphin-mistral-24b-venice-edition", model).ok, false, "the paid variant is a different model");
  assert.equal(validateIdentity("venice/uncensored:free", model).ok, false, "page slug is not the API id");
  assert.equal(validateIdentity(undefined, model).issue, "model_identity_missing");
});

test("simulation without a key: labelled, nothing sent to the network [SIMULATED]", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network must not be used"); });
  const env = envOf({}, { OMNIA_SIMULATION: "true" });
  const model = loadRegistry(env).models[0];
  const r = await executeRequest(env, model, { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.ok, true);
  assert.equal(r.simulated, true);
  assert.match(r.parsed.content, /^\[SIMULATION\]/);
  const s = await executeStream(env, model, { messages: [{ role: "user", content: "x" }] });
  assert.equal(s.simulated, true);
  assert.match(await s.response.text(), /SIMULATION/);
  assert.equal(globalThis.fetch.mock.calls.length, 0);
  // Without OMNIA_SIMULATION the missing key is an explicit error, never a fake answer.
  const real = await executeRequest(envOf(), model, { messages: [{ role: "user", content: "x" }] });
  assert.equal(real.ok, false);
  assert.equal(real.simulated, false);
});

test("tool calls only on models that declare tool calling", async () => {
  const model = loadRegistry(envOf()).models[0];
  assert.equal((await executeToolCall({}, model, { messages: [], tools: [{}] })).error, "tool_calling_unsupported");
  const unlid = loadRegistry(envOf()).models[1];
  assert.equal((await executeToolCall({}, unlid, { messages: [], tools: [] })).error, "no_tools");
});

test("simulator answers only chat and models endpoints", async () => {
  assert.equal((await simulatorFetch("https://x.test/v1/images/generations", { method: "POST", body: "{}" })).status, 501);
});

// ── /api/v1 through the Worker ────────────────────────────────────────────────
const workerEnv = (extra = {}) => ({ ...envOf({}, { OMNIA_PROVIDER_KEY_OPENROUTER: "super-secret-or-key", ...extra }), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: { async get() { return []; }, async put() {} } });
const get = (path) => new Request("https://w.test" + path, { headers: { Authorization: "Bearer t" } });

test("/api/v1 routes: auth, read-only, models/:id, providers, capabilities, legacy /models alias, no secrets", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("no network for non-live routes"); });
  const env = workerEnv();
  assert.equal((await worker.fetch(new Request("https://w.test/api/v1/models"), env)).status, 401);
  assert.equal((await worker.fetch(new Request("https://w.test/api/v1/models", { method: "POST", headers: { Authorization: "Bearer t" } }), env)).status, 405);
  assert.equal((await worker.fetch(get("/api/v1/unknown"), env)).status, 404);
  const models = await (await worker.fetch(get("/api/v1/models"), env)).json();
  const legacy = await (await worker.fetch(get("/models"), env)).json();
  assert.deepEqual(models, legacy, "legacy /models is an alias, not a second implementation");
  const one = await (await worker.fetch(get("/api/v1/models/or-venice-uncensored"), env)).json();
  assert.deepEqual({ access: one.access, cls: one.classification, routable: one.routable, streaming: one.capabilities.streaming }, { access: "FREE_PERMANENT", cls: "uncensored", routable: true, streaming: true });
  assert.equal((await worker.fetch(get("/api/v1/models/ghost"), env)).status, 404);
  const providers = await (await worker.fetch(get("/api/v1/providers"), env)).json();
  assert.deepEqual(providers.providers.map((p) => [p.id, p.access, p.enabled]), [["openrouter", "PAID", true], ["unlid", "PAID", false]]);
  const status = await (await worker.fetch(get("/api/v1/providers/status"), env)).json();
  assert.deepEqual(status.providers.map((p) => [p.id, p.connection]), [["openrouter", "configured_not_tested"], ["unlid", "disabled"]]);
  const caps = await (await worker.fetch(get("/api/v1/capabilities"), env)).json();
  assert.deepEqual(caps.engines.map((e) => [e.id, e.status]), [["llm", "IMPLEMENTED"], ["image", "NOT_IMPLEMENTED"], ["video", "NOT_IMPLEMENTED"]]);
  for (const body of [models, providers, status, caps, one]) assert.doesNotMatch(JSON.stringify(body), /super-secret-or-key/);
  assert.equal(globalThis.fetch.mock.calls.length, 0);
});

test("worker in simulation: chat answers are labelled and never reach the network [SIMULATED]", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network must not be used"); });
  const env = { ...envOf({}, { OMNIA_SIMULATION: "true" }), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: { async get() { return []; }, async put() {} } };
  const res = await worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "x" }] }) }), env);
  const text = await res.text();
  assert.match(text, /"simulated":true/);
  assert.match(text, /SIMULATION/);
  assert.equal(globalThis.fetch.mock.calls.length, 0);
  const status = await (await worker.fetch(get("/api/v1/providers/status"), env)).json();
  assert.equal(status.providers[0].connection, "simulated");
});

test("listProviders groups models by provider", () => {
  assert.deepEqual(listProviders(envOf()).map(({ provider, models }) => [provider.id, models.map((m) => m.id)]), [["openrouter", ["or-venice-uncensored"]], ["unlid", ["unlid-dsv41-flash-abl"]]]);
});
