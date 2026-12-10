import test from "node:test";
import assert from "node:assert/strict";
import { candidates, chatThroughRegistry, complianceIssues, describeRegistry, parseTurn } from "../cloudflare/omnia-model-registry.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

const base = {
  classification: "abliterated",
  access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) },
  verification: { status: "verified", verifiedAt: "2026-12-09" },
  endpoint: "https://provider.test/v1",
  apiKeySecret: "OMNIA_PROVIDER_KEY_A",
  modalities: ["text"],
  retryBaseMs: 1
};
const envWith = (models, defaults = {}) => ({
  OMNIA_PROVIDER_KEY_A: "k-a",
  OMNIA_PROVIDER_KEY_B: "k-b",
  OMNIA_MODEL_REGISTRY: JSON.stringify({ defaults, models })
});
const ok = (content, model) => new Response(JSON.stringify({ model, choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { status: 200 });

test("a standard (non-compliant) model is never routable, even if verified", () => {
  const env = envWith([{ ...base, id: "std", modelId: "gpt-x", classification: "standard" }]);
  assert.deepEqual(candidates(env), []);
  assert.ok(complianceIssues(JSON.parse(env.OMNIA_MODEL_REGISTRY).models[0], env).includes("classification_not_compliant"));
});

test("unverified, disabled, keyless, http and wrong-modality entries are excluded with explicit reasons", () => {
  const env = envWith([
    { ...base, id: "unverified", modelId: "m1", verification: { status: "unverified" } },
    { ...base, id: "disabled", modelId: "m2", enabled: false },
    { ...base, id: "nokey", modelId: "m3", apiKeySecret: "OMNIA_PROVIDER_KEY_MISSING" },
    { ...base, id: "badkey", modelId: "m4", apiKeySecret: "OPENAI_API_KEY" },
    { ...base, id: "http", modelId: "m5", endpoint: "http://provider.test/v1" },
    { ...base, id: "vision-only", modelId: "m6", modalities: ["vision"] }
  ]);
  assert.deepEqual(candidates(env), []);
  const issues = Object.fromEntries(describeRegistry(env).models.map((m) => [m.id, m.issues]));
  assert.ok(issues.unverified.includes("not_verified"));
  assert.ok(issues.disabled.includes("disabled"));
  assert.ok(issues.nokey.includes("api_key_secret_missing"));
  assert.ok(issues.badkey.includes("api_key_secret_name_invalid"));
  assert.ok(issues.http.includes("endpoint_invalid"));
  assert.ok(issues["vision-only"].includes("modality_unsupported"));
});

test("local inference on localhost without a key is allowed when declared explicitly", () => {
  const env = envWith([{ ...base, id: "local", modelId: "qwen-abliterated", endpoint: "http://localhost:11434/v1", apiKeySecret: null }]);
  assert.equal(candidates(env).length, 1);
});

test("registry description never leaks secret values", () => {
  const env = envWith([{ ...base, id: "a", modelId: "m" }]);
  const text = JSON.stringify(describeRegistry(env));
  assert.doesNotMatch(text, /k-a/);
  assert.doesNotMatch(text, /OMNIA_PROVIDER_KEY_A/);
});

test("requested, then default, then priority ordering", () => {
  const env = envWith([
    { ...base, id: "a", modelId: "ma", priority: 1 },
    { ...base, id: "b", modelId: "mb", priority: 2, apiKeySecret: "OMNIA_PROVIDER_KEY_B" },
    { ...base, id: "c", modelId: "mc", priority: 3 }
  ], { text: "c" });
  assert.deepEqual(candidates(env).map((m) => m.id), ["c", "a", "b"]);
  assert.deepEqual(candidates(env, { requested: "b" }).map((m) => m.id), ["b", "c", "a"]);
});

test("falls back only to another compliant model on 5xx, never to a standard one", async () => {
  const env = envWith([
    { ...base, id: "a", modelId: "ma", priority: 1 },
    { ...base, id: "std", modelId: "gpt-std", classification: "standard", priority: 0 },
    { ...base, id: "b", modelId: "mb", priority: 2, apiKeySecret: "OMNIA_PROVIDER_KEY_B" }
  ]);
  const calls = [];
  const result = await chatThroughRegistry(env, {
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push([body.model, init.headers.Authorization]);
      return body.model === "ma" ? new Response("{}", { status: 503 }) : ok("hello", "mb");
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.model.id, "b");
  // 503 is retried on the same model (2 retries), then the next COMPLIANT model is used.
  assert.deepEqual(calls, [["ma", "Bearer k-a"], ["ma", "Bearer k-a"], ["ma", "Bearer k-a"], ["mb", "Bearer k-b"]]);
});

test("a provider answering with a different model identity is rejected", async () => {
  const env = envWith([{ ...base, id: "a", modelId: "huihui-ai/Qwen3-8B-abliterated" }]);
  const result = await chatThroughRegistry(env, { messages: [], fetchImpl: async () => ok("x", "gpt-4o") });
  assert.equal(result.ok, false);
  assert.ok(result.attempts.some((a) => a.status === "model_identity_mismatch"));
});

test("no compliant model yields an explicit unavailable state", async () => {
  const result = await chatThroughRegistry({}, { messages: [], fetchImpl: async () => { throw new Error("must not call"); } });
  assert.deepEqual(result, { ok: false, error: "no_compliant_model", attempts: [] });
});

test("parseTurn accepts plain text, extracts JSON, and rejects unknown actions", () => {
  const A = new Set(["none", "open_visualization"]);
  const S = new Set(["none", "map"]);
  assert.deepEqual(parseTurn("Bonjour", A, S), { reply: "Bonjour", action: "none", scene: "none" });
  assert.deepEqual(parseTurn('Voici: {"reply":"Carte","action":"open_visualization","scene":"map"}', A, S), { reply: "Carte", action: "open_visualization", scene: "map" });
  assert.equal(parseTurn('{"reply":"x","action":"run_shell","scene":"none"}', A, S), null);
});

test("/models requires authentication and returns the public registry", async () => {
  const env = { ...envWith([{ ...base, id: "a", modelId: "m" }]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t" };
  const denied = await worker.fetch(new Request("https://w.test/models"), env);
  assert.equal(denied.status, 401);
  const res = await worker.fetch(new Request("https://w.test/models", { headers: { Authorization: "Bearer t" } }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.policy.silentFallback, false);
  assert.equal(body.models[0].routable, true);
});
