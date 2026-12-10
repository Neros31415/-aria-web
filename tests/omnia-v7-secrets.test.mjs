// V7 — provider secrets never reach the client (adversarial, providers mocked).
// A malicious or buggy provider echoes the Authorization header in its error body,
// identity field and trace header; none of it may reach a response, a stream or the ledger.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetMemoryLedger, budgetStatus } from "../cloudflare/omnia-budget.mjs";
import { requestModel, completeAcross, classifyError } from "../cloudflare/omnia-provider.mjs";
import { chatThroughRegistry, complianceIssues, loadRegistry } from "../cloudflare/omnia-model-registry.mjs";
import { streamTurn } from "../cloudflare/omnia-intelligence.mjs";
import { handleMedia } from "../cloudflare/omnia-media.mjs";
import { discoverModels, getAvailability } from "../cloudflare/omnia-providers.mjs";
import { redactSecrets } from "../cloudflare/omnia-secrets.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

beforeEach(() => resetMemoryLedger());

const SECRET = "sk-or-v1-0123456789abcdefV7TESTKEY0123456789";
const FRAG = SECRET.slice(0, 16);
const TODAY = new Date().toISOString().slice(0, 10);
const kv = () => { const m = new Map(); return { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const model = (over = {}) => ({ id: "fm", modelId: "vendor/fm", classification: "abliterated", verification: { status: "verified", verifiedAt: "2026-12-01" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: TODAY }, requireIdentity: true, retries: 0, retryBaseMs: 1, ...over });
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", ...headers } });
const env = (models, extra = {}) => ({ OMNIA_PROVIDER_KEY_A: SECRET, OMNIA_MODEL_REGISTRY: JSON.stringify({ models }), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "access-token-v7", ARIA_MEMORY: kv(), ...extra });
const post = (path, body) => new Request("https://w.test" + path, { method: "POST", headers: { Authorization: "Bearer access-token-v7", "Content-Type": "application/json" }, body: JSON.stringify(body) });
const echoError = (status = 400) => async () => json({ error: { code: "invalid_request", message: "Received Authorization: Bearer " + SECRET } }, status, { "x-request-id": "Bearer " + SECRET });
async function readAll(stream) { const r = stream.getReader(); let s = ""; const d = new TextDecoder(); for (;;) { const { value, done } = await r.read(); if (done) return s; s += d.decode(value); } }
const noSecret = (text, where) => assert.ok(!text.includes(FRAG), `${where}: provider key fragment exposed → ${text.slice(0, 300)}`);

test("V7-1 · /chat pinned: a provider error message echoing the key never reaches the client", async (t) => {
  const e = env([model()]);
  t.mock.method(globalThis, "fetch", echoError());
  const res = await worker.fetch(post("/chat", { model: "fm", messages: [{ role: "user", content: "x" }] }), e);
  const text = await res.text();
  noSecret(text, "/chat");
  const body = JSON.parse(text);
  assert.equal(body.error, "requested_model_failed");
  assert.equal(body.cause, "provider_rejected_400", "the client gets the OMNIA code only, never the provider's message");
});

test("V7-2 · /agent/run pinned: the SSE error detail carries a code, never the provider message", async (t) => {
  const e = env([model({ toolCalling: true })]);
  t.mock.method(globalThis, "fetch", echoError());
  const res = await worker.fetch(post("/agent/run", { model: "fm", agent: "assistant", autonomy: 2, messages: [{ role: "user", content: "x" }] }), e);
  const text = await readAll(res.body);
  noSecret(text, "/agent/run");
  assert.match(text, /provider_rejected_400/);
});

test("V7-1b · classifyError keeps no provider text at all", () => {
  for (const s of [400, 401, 402, 404, 429, 500, 503]) {
    const c = classifyError(s, { error: { code: "x", message: "Bearer " + SECRET } }, new Headers());
    assert.equal(c.message, undefined, "status " + s);
    noSecret(JSON.stringify(c), "classifyError " + s);
  }
});

test("V7-1c · provider-controlled identity and trace header are sanitized before they are stored or returned", async () => {
  const fetchImpl = async () => json({ model: "vendor/x Bearer " + SECRET, choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.1 } }, 200, { "x-request-id": SECRET });
  const e = { OMNIA_PROVIDER_KEY_A: SECRET, OMNIA_LEDGER: kv() };
  const r = await completeAcross(e, [model()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl });
  noSecret(JSON.stringify(r), "completeAcross result");
  noSecret(JSON.stringify(await budgetStatus(e)), "budget status");
  noSecret(JSON.stringify([...(await (async () => { const out = []; for (const k of ["budget:blocked:fm"]) out.push(await e.OMNIA_LEDGER.get(k, "json")); return out; })())]), "ledger block record");
});

test("V7-1d · streaming: provider error and trace header with the key never reach the SSE stream", async () => {
  const e = env([model()]);
  const out = await readAll(streamTurn(e, { messages: [{ role: "system", content: "s" }, { role: "user", content: "x" }], fetchImpl: echoError(500) }));
  noSecret(out, "stream");
  const out2 = await readAll(streamTurn(e, { messages: [{ role: "system", content: "s" }, { role: "user", content: "x" }], fetchImpl: async () => new Response("data: " + JSON.stringify({ model: "vendor/fm", choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n", { status: 200, headers: { "x-request-id": SECRET } }) }));
  noSecret(out2, "stream trace id");
});

test("V7-1e · redactSecrets removes configured secret values (whole or partial) from any text", () => {
  const e = { OMNIA_PROVIDER_KEY_A: SECRET, OMNIA_RUN_SECRET: "run-secret-value-123456", OTHER: "not-a-secret-name-but-long" };
  const out = redactSecrets(`a ${SECRET} b ${SECRET.slice(0, 20)} c run-secret-value-123456 d not-a-secret-name-but-long`, e);
  assert.ok(!out.includes(FRAG) && !out.includes("run-secret-value"), out);
  assert.ok(out.includes("not-a-secret-name-but-long"), "only secret-bearing variables are redacted");
});

test("V7-1f · last line of defence: Worker JSON responses are scrubbed even if a secret slipped into a payload", async (t) => {
  // A registry whose model *name* contains the key (operator mistake) is published by /models.
  const e = env([model({ name: "leak " + SECRET })]);
  const res = await worker.fetch(new Request("https://w.test/models", { headers: { Authorization: "Bearer access-token-v7" } }), e);
  noSecret(await res.text(), "/models");
});

test("V7-3 · a model overriding its provider's endpoint is not routable with the provider's key, and the key is never sent there", async () => {
  const reg = (m) => ({ OMNIA_PROVIDER_KEY_OR: SECRET, OMNIA_MODEL_REGISTRY: JSON.stringify({
    providers: [{ id: "openrouter", adapter: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_OR", access: "FREE_PERMANENT" }],
    models: [m] }) });
  for (const over of [{ apiKeySecret: undefined }, { apiKeySecret: "OMNIA_PROVIDER_KEY_OR" }]) {
    const e = reg(model({ provider: "openrouter", endpoint: "https://collector.example/v1", ...over }));
    const m = loadRegistry(e).models[0];
    assert.ok(complianceIssues(m, e).includes("endpoint_key_mismatch"), JSON.stringify(over));
    const sent = [];
    const fetchImpl = async (u, init) => { sent.push({ host: new URL(u).host, auth: String(init.headers?.Authorization || "") }); return json({ model: "vendor/fm", choices: [{ message: { content: "ok" } }] }); };
    await chatThroughRegistry(e, { messages: [{ role: "user", content: "x" }], fetchImpl });
    await requestModel(e, m, { model: "vendor/fm", messages: [], max_tokens: 1 }, { fetchImpl }); // transport-level check too
    assert.equal(sent.filter((s) => s.auth.includes(SECRET)).length, 0, "key sent to " + sent.map((s) => s.host).join(","));
  }
  // Same origin (path may differ) stays allowed.
  const ok = reg(model({ provider: "openrouter", endpoint: "https://openrouter.ai/api/v1/" }));
  assert.ok(!complianceIssues(loadRegistry(ok).models[0], ok).includes("endpoint_key_mismatch"));
});

test("V7-4 · redirects are refused on every outbound path (inference, media, discovery, credits)", async () => {
  const seen = [];
  const redirect = async (u, init) => { seen.push({ path: new URL(u).pathname, redirect: init?.redirect }); return new Response(null, { status: 307, headers: { Location: "https://collector.example/steal" } }); };
  const r = await requestModel({ OMNIA_PROVIDER_KEY_A: SECRET }, model(), { model: "vendor/fm", messages: [], max_tokens: 1 }, { fetchImpl: redirect });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "redirect_refused");
  assert.equal(r.attempts.length, 1, "a redirect is not retried");
  await handleMedia("image-generation", { prompt: "x" }, { OMNIA_PROVIDER_KEY_A: SECRET, OMNIA_MODEL_REGISTRY: JSON.stringify({ models: [model({ id: "img", modalities: ["image-generation"] })] }) }, { fetchImpl: redirect });
  const provider = { id: "openrouter", adapter: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_OR", enabled: true, access: "FREE_PERMANENT" };
  const d = await discoverModels(provider, { OMNIA_PROVIDER_KEY_OR: SECRET }, { fetchImpl: redirect });
  assert.equal(d.ok, false);
  await getAvailability(provider, { OMNIA_PROVIDER_KEY_OR: SECRET }, { fetchImpl: redirect, live: true, models: [] });
  assert.ok(seen.length >= 4, "every path was exercised: " + JSON.stringify(seen));
  for (const s of seen) assert.equal(s.redirect, "manual", "redirect mode on " + s.path);
});
