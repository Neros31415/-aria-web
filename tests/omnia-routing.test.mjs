// Manual (pinned) vs automatic model selection on every call path. Mocked providers.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resolveSelection, chatThroughRegistry } from "../cloudflare/omnia-model-registry.mjs";
import { streamTurn } from "../cloudflare/omnia-intelligence.mjs";
import { callModel } from "../cloudflare/omnia-cognitive.mjs";
import { handleMedia } from "../cloudflare/omnia-media.mjs";
import { resetMemoryLedger } from "../cloudflare/omnia-budget.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

beforeEach(() => resetMemoryLedger());
const m = (id, over = {}) => ({ id, modelId: "v/" + id, classification: "abliterated", access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) }, verification: { status: "verified", verifiedAt: "2026-12-10" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], retries: 0, retryBaseMs: 1, ...over });
const env = (models, extra = {}) => ({ OMNIA_PROVIDER_KEY_A: "k", OMNIA_MODEL_REGISTRY: JSON.stringify({ models }), ...extra });
const three = () => env([m("a", { priority: 1, toolCalling: true }), m("b", { priority: 2, toolCalling: true }), m("paid", { access: "PAID", pricing: { inputUsdPerM: 1, outputUsdPerM: 1 }, priority: 3 })]);
const asking = (failFor = new Set()) => { const asked = []; const f = async (_u, init) => { const b = JSON.parse(init.body); asked.push(b.model); if (failFor.has(b.model)) return new Response("", { status: 503 }); if (b.stream) return new Response(`data: ${JSON.stringify({ model: b.model, choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } }); return new Response(JSON.stringify({ model: b.model, choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { headers: { "Content-Type": "application/json" } }); }; f.asked = asked; return f; };
const events = async (stream) => (await new Response(stream).text()).trim().split("\n\n").map((b) => { const [e, d] = b.split("\n"); return { event: e.slice(7), data: JSON.parse(d.slice(6)) }; });

test("resolveSelection: auto, pinned, unknown and unavailable (alternatives offered, never activated)", () => {
  const e = three();
  assert.deepEqual(resolveSelection(e, {}).models.map((x) => x.id), ["a", "b"]);
  assert.equal(resolveSelection(e, { requested: "auto" }).mode, "auto");
  const pinned = resolveSelection(e, { requested: "b" });
  assert.deepEqual({ mode: pinned.mode, ids: pinned.models.map((x) => x.id) }, { mode: "pinned", ids: ["b"] });
  const unknown = resolveSelection(e, { requested: "nope" });
  assert.deepEqual({ error: unknown.error, alt: unknown.alternatives, act: unknown.alternativesActivated, models: unknown.models.length }, { error: "requested_model_unknown", alt: ["a", "b"], act: false, models: 0 });
  const unavailable = resolveSelection(e, { requested: "paid" });
  assert.equal(unavailable.error, "requested_model_unavailable");
  assert.equal(unavailable.requested, "paid");
  assert.ok(unavailable.cause.includes("paid_endpoints_disabled"));
  assert.deepEqual(unavailable.models, []);
});

test("streaming: a pinned model that fails is never replaced", async () => {
  const f = asking(new Set(["v/b"]));
  const ev = await events(streamTurn(three(), { requested: "b", messages: [{ role: "user", content: "x" }], fetchImpl: f }));
  assert.deepEqual(f.asked, ["v/b"], "only the requested model is contacted");
  assert.ok(!ev.some((e) => e.event === "switch" || e.event === "delta"));
  const err = ev.at(-1);
  assert.equal(err.event, "error");
  assert.deepEqual({ error: err.data.error, requested: err.data.requested, act: err.data.alternativesActivated }, { error: "requested_model_failed", requested: "b", act: false });
  assert.ok(err.data.cause, "the cause is exposed");
});

test("streaming: pinned model succeeds and is reported as pinned; unavailable pinned model is refused with alternatives", async () => {
  const f = asking();
  const ok = await events(streamTurn(three(), { requested: "b", messages: [{ role: "user", content: "x" }], fetchImpl: f }));
  assert.deepEqual({ model: ok[0].data.model.id, sel: ok[0].data.selection, req: ok[0].data.requested }, { model: "b", sel: "pinned", req: "b" });
  const f2 = asking();
  const ko = await events(streamTurn(three(), { requested: "paid", messages: [{ role: "user", content: "x" }], fetchImpl: f2 }));
  assert.equal(ko[0].data.error, "requested_model_unavailable");
  assert.deepEqual(ko[0].data.alternatives, ["a", "b"]);
  assert.equal(f2.asked.length, 0);
});

test("streaming: a pinned model lacking a required capability (vision) fails explicitly", async () => {
  const f = asking();
  const img = [{ role: "user", content: [{ type: "text", text: "décris" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }];
  const ev = await events(streamTurn(three(), { requested: "a", messages: img, fetchImpl: f }));
  assert.equal(ev[0].data.error, "requested_model_unavailable");
  assert.ok(ev[0].data.cause.includes("modality_unsupported"));
  assert.equal(f.asked.length, 0);
});

test("non-streaming chat: pinned failure has no fallback; auto mode falls back and reports it", async () => {
  const f = asking(new Set(["v/a"]));
  const pinned = await chatThroughRegistry(three(), { requested: "a", messages: [{ role: "user", content: "x" }], fetchImpl: f });
  assert.equal(pinned.error, "requested_model_failed");
  assert.deepEqual(f.asked, ["v/a"]);
  const f2 = asking(new Set(["v/a"]));
  const auto = await chatThroughRegistry(three(), { messages: [{ role: "user", content: "x" }], fetchImpl: f2 });
  assert.equal(auto.ok, true);
  assert.deepEqual({ model: auto.model.id, sel: auto.selection, from: auto.fallbackFrom }, { model: "b", sel: "auto", from: "a" });
});

test("agents: pinned model is never replaced; automatic fallback is traced", async () => {
  const f = asking(new Set(["v/a"]));
  const pinned = await callModel(three(), { requested: "a", messages: [{ role: "user", content: "x" }], fetchImpl: f });
  assert.equal(pinned.error, "requested_model_failed");
  assert.deepEqual(f.asked, ["v/a"]);
  const auto = await callModel(three(), { messages: [{ role: "user", content: "x" }], fetchImpl: asking(new Set(["v/a"])) });
  assert.deepEqual({ model: auto.model.id, from: auto.fallbackFrom }, { model: "b", from: "a" });
});

test("media: pinned model is never replaced", async () => {
  const e = env([m("i1", { modalities: ["image-generation"], priority: 1 }), m("i2", { modalities: ["image-generation"], priority: 2 })]);
  const asked = [];
  const f = async (_u, init) => { asked.push(JSON.parse(init.body).model); return new Response("", { status: 503 }); };
  const r = await handleMedia("image-generation", { prompt: "phare", model: "i2" }, e, { fetchImpl: f });
  assert.equal(r.body.error, "requested_model_failed");
  assert.deepEqual(asked, ["v/i2"]);
  assert.equal((await handleMedia("image-generation", { prompt: "phare", model: "../x" }, e, { fetchImpl: f })).body.error, "invalid_model");
});

test("worker /chat: unknown pinned model → 404 with alternatives, nothing called", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("no network"); });
  const e = { ...three(), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: { async get() { return []; }, async put() {} } };
  const res = await worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ model: "ghost", messages: [{ role: "user", content: "x" }] }) }), e);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.deepEqual({ error: body.error, requested: body.requested, alt: body.alternatives, act: body.alternativesActivated }, { error: "requested_model_unknown", requested: "ghost", alt: ["a", "b"], act: false });
  assert.equal(globalThis.fetch.mock.calls.length, 0);
});
