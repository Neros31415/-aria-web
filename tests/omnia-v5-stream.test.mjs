// V5 — streaming, cancellation and model identity (adversarial, providers mocked).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { authorize, budgetStatus, resetMemoryLedger } from "../cloudflare/omnia-budget.mjs";
import { completeAcross, identityMatches } from "../cloudflare/omnia-provider.mjs";
import { streamTurn } from "../cloudflare/omnia-intelligence.mjs";
import { handleMedia } from "../cloudflare/omnia-media.mjs";

beforeEach(() => resetMemoryLedger());

const TODAY = new Date().toISOString().slice(0, 10);
const kv = () => { const m = new Map(); return { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const model = (over = {}) => ({ id: "fm", modelId: "vendor/fm", classification: "abliterated", verification: { status: "verified", verifiedAt: "2026-12-01" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: TODAY }, retries: 0, retryBaseMs: 1, ...over });
const regEnv = (models, extra = {}) => ({ OMNIA_PROVIDER_KEY_A: "k-123456789012", OMNIA_MODEL_REGISTRY: JSON.stringify({ models }), ...extra });
const MSGS = [{ role: "system", content: "s" }, { role: "user", content: "x" }];
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
const sseText = (chunks, done = true) => chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") + (done ? "data: [DONE]\n\n" : "");
const closedSse = (chunks, done = true) => new Response(sseText(chunks, done), { status: 200, headers: { "Content-Type": "text/event-stream" } });
/** Upstream SSE that emits `chunks` then stays open until cancelled or aborted. */
function openSse(chunks, signal) {
  const state = { cancelled: false, aborted: false };
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(c) { for (const ch of chunks) c.enqueue(enc.encode("data: " + JSON.stringify(ch) + "\n\n")); signal?.addEventListener("abort", () => { state.aborted = true; try { c.error(new DOMException("aborted", "AbortError")); } catch {} }); },
    cancel() { state.cancelled = true; }
  });
  return { res: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }), state };
}
async function readAll(stream) { const r = stream.getReader(); let s = ""; const d = new TextDecoder(); for (;;) { const { value, done } = await r.read(); if (done) return s; s += d.decode(value); } }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms) => Promise.race([p.then((v) => ({ done: true, v })), wait(ms).then(() => ({ done: false }))]);
const chunk = (m, content, extra = {}) => ({ ...(m === undefined ? {} : { model: m }), choices: [{ delta: { content } , finish_reason: extra.finish ?? null }], ...(extra.usage ? { usage: extra.usage } : {}) });

test("V5-1 · every streamed round (tool follow-ups included) verifies model identity", async () => {
  const env = regEnv([model({ toolCalling: true })]);
  let n = 0;
  const fetchImpl = async () => (++n === 1
    ? closedSse([{ model: "vendor/fm", choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "memory_save", arguments: "{\"text\":\"x\"}" } }] }, finish_reason: "tool_calls" }] }])
    : closedSse([chunk("vendor/impostor", "HIJACK", { finish: "stop" })]));
  const out = await readAll(streamTurn(env, { messages: MSGS, fetchImpl, serverTools: { memory_save: async () => ({ ok: true }) } }));
  assert.ok(!out.includes("HIJACK"), "content from an unverified identity was streamed");
  assert.match(out, /event: error/);
  assert.equal((await authorize(env, model())).reason, "model_blocked", "the impostor round blocks the model");
});

test("V5-2 · identity mismatch on a stream closes the upstream connection immediately", async () => {
  const env = regEnv([model({ timeoutMs: 5000 })]);
  let up;
  const fetchImpl = async (_u, init) => { up = openSse([chunk("vendor/impostor", "x")], init.signal); return up.res; };
  const r = await withTimeout(readAll(streamTurn(env, { messages: MSGS, fetchImpl })), 2000);
  assert.ok(r.done, "client stream not closed");
  await wait(20);
  assert.ok(up.state.cancelled || up.state.aborted, "upstream still open after identity rejection");
});

test("V5-3 · client disconnect aborts the upstream generation promptly, settles, and starts no other request", async () => {
  const ledger = kv();
  const env = regEnv([model({ timeoutMs: 5000 }), model({ id: "fm2", modelId: "vendor/fm2", timeoutMs: 5000 })], { OMNIA_LEDGER: ledger });
  let up, calls = 0;
  const fetchImpl = async (_u, init) => { calls++; up = openSse([chunk("vendor/fm", "hello")], init.signal); return up.res; };
  const reader = streamTurn(env, { messages: MSGS, fetchImpl }).getReader();
  const dec = new TextDecoder(); let seen = "";
  while (!seen.includes("event: delta")) { const { value, done } = await reader.read(); if (done) break; seen += dec.decode(value); }
  await reader.cancel();
  await wait(150);
  assert.ok(up.state.cancelled || up.state.aborted, "upstream generation continues after the client left");
  assert.equal(calls, 1, "no fallback request after the client left");
  assert.equal((await budgetStatus(env)).today.unverifiedCost.fm, 1, "the interrupted call was settled (cost unverified)");
});

test("V5-4 · streaming identity mismatch is settled with its reported cost and blocks the model durably", async () => {
  const ledger = kv();
  const env = regEnv([model()], { OMNIA_LEDGER: ledger });
  const fetchImpl = async () => closedSse([chunk("vendor/impostor", "x", { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.3 } })]);
  await readAll(streamTurn(env, { messages: MSGS, fetchImpl }));
  resetMemoryLedger(); // drop in-isolate locks: the block must be DURABLE
  const next = await authorize(env, model());
  assert.equal(next.ok, false, "impostor stream left the model authorized");
  assert.equal(next.reason, "model_blocked");
  const block = await ledger.get("budget:blocked:fm", "json");
  assert.equal(block.reason, "model_identity_mismatch");
  assert.equal(block.reportedUsd, 0.3);
});

test("V5-5 · a response without model identity is rejected by default; requireIdentity:false is the only opt-out", async () => {
  assert.equal(identityMatches(undefined, model()), "model_identity_missing");
  assert.equal(identityMatches(undefined, model({ requireIdentity: false })), null);
  const r = await completeAcross({ OMNIA_PROVIDER_KEY_A: "k-123456789012" }, [model()], { messages: [{ role: "user", content: "x" }] }, { fetchImpl: async () => json({ choices: [{ message: { content: "ok" } }] }) });
  assert.equal(r.ok, false);
  assert.equal(r.lastError, "model_identity_missing");
  const out = await readAll(streamTurn(regEnv([model()]), { messages: MSGS, fetchImpl: async () => closedSse([chunk(undefined, "ANON", { finish: "stop" })]) }));
  assert.ok(!out.includes("ANON"), "anonymous stream content delivered");
});

test("V5-6 · identity holds for every fragment: a mid-stream model switch interrupts the stream and blocks the model", async () => {
  const env = regEnv([model()], { OMNIA_LEDGER: kv() });
  const fetchImpl = async () => closedSse([chunk("vendor/fm", "A"), chunk("vendor/impostor", "SWITCHED", { finish: "stop" })]);
  const out = await readAll(streamTurn(env, { messages: MSGS, fetchImpl }));
  assert.ok(!out.includes("SWITCHED"), "content from a second identity was streamed");
  assert.match(out, /event: error\ndata: \{"error":"stream_interrupted"/);
  assert.ok(!/event: done/.test(out));
  assert.equal((await authorize(env, model())).reason, "model_blocked");
});

test("V5-6b · a later fragment without identity is rejected too (identity on every fragment)", async () => {
  const out = await readAll(streamTurn(regEnv([model()]), { messages: MSGS, fetchImpl: async () => closedSse([chunk("vendor/fm", "A"), chunk(undefined, "ANON2", { finish: "stop" })]) }));
  assert.ok(!out.includes("ANON2"));
});

test("V5-7 · a stream cut without [DONE] nor finish_reason is reported as interrupted, not done", async () => {
  const env = regEnv([model()], { OMNIA_LEDGER: kv() });
  const out = await readAll(streamTurn(env, { messages: MSGS, fetchImpl: async () => closedSse([chunk("vendor/fm", "partial")], false) }));
  assert.ok(!/event: done/.test(out), "truncated stream reported as done");
  assert.match(out, /stream_interrupted/);
  assert.equal((await budgetStatus(env)).today.unverifiedCost.fm, 1, "the truncated call is still settled");
});

test("V5-7b · a clean stream ending with finish_reason (no [DONE]) is still accepted", async () => {
  const out = await readAll(streamTurn(regEnv([model()]), { messages: MSGS, fetchImpl: async () => closedSse([chunk("vendor/fm", "ok", { finish: "stop" })], false) }));
  assert.match(out, /event: done/);
});

test("V5-9 · a stalled stream is aborted at the timeout and the upstream is closed", async () => {
  const env = regEnv([model({ timeoutMs: 200 })]);
  let up;
  const fetchImpl = async (_u, init) => { up = openSse([chunk("vendor/fm", "a")], init.signal); return up.res; };
  const r = await withTimeout(readAll(streamTurn(env, { messages: MSGS, fetchImpl })), 2000);
  assert.ok(r.done, "stream never ended");
  assert.match(r.v, /stream_interrupted/);
  assert.ok(up.state.cancelled || up.state.aborted);
});

test("V5-8 · media provider calls time out (and the upstream request is aborted)", async () => {
  const env = regEnv([model({ id: "img", modelId: "vendor/img", modalities: ["image-generation"], timeoutMs: 200 })]);
  let aborted = false;
  const fetchImpl = (_u, init) => new Promise((_, rej) => init?.signal?.addEventListener("abort", () => { aborted = true; rej(new DOMException("aborted", "AbortError")); }));
  const r = await withTimeout(handleMedia("image-generation", { prompt: "x" }, env, { fetchImpl }), 1500);
  assert.ok(r.done, "media request still pending");
  assert.ok(aborted);
  assert.equal(r.v.status, 502);
  assert.equal(r.v.body.attempts[0].status, "timeout");
});
