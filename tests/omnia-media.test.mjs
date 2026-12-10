import test from "node:test";
import assert from "node:assert/strict";
import { handleMedia, mediaCapabilities } from "../cloudflare/omnia-media.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

const model = (id, modalities, classification = "abliterated") => ({ id, modelId: id + "-model", classification, access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) },  verification: { status: "verified", verifiedAt: "2026-12-09" }, endpoint: "https://m.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_M", modalities });
const envOf = (models) => ({ OMNIA_PROVIDER_KEY_M: "km", OMNIA_MODEL_REGISTRY: JSON.stringify({ models }) });

test("capabilities reflect compliant models and adapter status", () => {
  const caps = Object.fromEntries(mediaCapabilities(envOf([model("img", ["image-generation"]), model("vid", ["video-generation"]), model("std-img", ["image-generation"], "standard")])).map((c) => [c.kind, c]));
  assert.deepEqual(caps["image-generation"].models, ["img"]);
  assert.equal(caps["image-generation"].available, true);
  assert.equal(caps["video-generation"].available, false);
  assert.equal(caps["video-generation"].adapter, "not_implemented");
  assert.equal(caps["audio-stt"].available, false);
});

test("image generation goes only to compliant models and returns data URLs", async () => {
  const calls = [];
  const env = envOf([model("std", ["image-generation"], "standard"), model("img", ["image-generation"])]);
  const out = await handleMedia("image-generation", { prompt: "une ville géométrique", size: "512x512" }, env, {
    fetchImpl: async (url, init) => { calls.push([url, JSON.parse(init.body).model, init.headers.Authorization]); return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgo=" }] })); }
  });
  assert.equal(out.status, 200);
  assert.deepEqual(calls, [["https://m.test/v1/images/generations", "img-model", "Bearer km"]]);
  assert.equal(out.body.images[0], "data:image/png;base64,iVBORw0KGgo=");
});

test("speech-to-text sends multipart audio; text-to-speech returns audio", async () => {
  const env = envOf([model("stt", ["audio-stt"]), model("tts", ["audio-tts"])]);
  let form;
  const stt = await handleMedia("audio-stt", { audio: "data:audio/webm;base64,GkXfo0AgQoaBAUL3", language: "fr" }, env, { fetchImpl: async (_u, init) => { form = init.body; return new Response(JSON.stringify({ text: "bonjour omnia" })); } });
  assert.equal(stt.body.text, "bonjour omnia");
  assert.equal(form.get("model"), "stt-model");
  assert.equal(form.get("language"), "fr");
  assert.equal(form.get("file").type, "audio/webm");
  const tts = await handleMedia("audio-tts", { text: "Bonjour" }, env, { fetchImpl: async () => new Response(new Uint8Array([73, 68, 51, 4])) });
  assert.equal(tts.body.audio, "data:audio/mpeg;base64,SUQzBA==");
});

test("explicit unavailability: no model, adapter missing, invalid input", async () => {
  assert.equal((await handleMedia("image-generation", { prompt: "x" }, envOf([]))).body.error, "no_compliant_model");
  assert.equal((await handleMedia("video-generation", { prompt: "x" }, envOf([model("v", ["video-generation"])]))).status, 501);
  assert.equal((await handleMedia("audio-stt", { audio: "https://evil.test/a.mp3" }, envOf([model("s", ["audio-stt"])]))).body.error, "invalid_audio");
  assert.equal((await handleMedia("teleport", {}, envOf([]))).status, 404);
});

test("worker exposes /media routes behind authentication", async () => {
  const env = { ...envOf([model("img", ["image-generation"])]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t" };
  assert.equal((await worker.fetch(new Request("https://w.test/media/capabilities"), env)).status, 401);
  const caps = await (await worker.fetch(new Request("https://w.test/media/capabilities", { headers: { Authorization: "Bearer t" } }), env)).json();
  assert.equal(caps.media.find((c) => c.kind === "image-generation").available, true);
  const r = await worker.fetch(new Request("https://w.test/media/audio-stt", { method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify({ audio: "data:audio/webm;base64,AAAA" }) }), env);
  assert.equal(r.status, 503);
});
