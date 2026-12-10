// Cycle 4 — provider integration tests against a local HTTP mock of the Unlid
// OpenAI-compatible API (formats from unlid.ai docs/FAQ: Bearer ul- keys,
// x-unlid-trace-id header, 401/402/429/503 model_paused, tool_calls, streaming).
import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import worker from "../cloudflare/aria-brain-staging.mjs";
import { completeAcross, costOf, identityMatches, parseCompletion } from "../cloudflare/omnia-provider.mjs";
import { callModel, drive, newRun } from "../cloudflare/omnia-cognitive.mjs";
import { candidates } from "../cloudflare/omnia-model-registry.mjs";
import { resetMemoryLedger } from "../cloudflare/omnia-budget.mjs";
// Each test is a fresh deployment: fail-closed locks are per isolate (V2) and must not leak between tests.
beforeEach(() => resetMemoryLedger());

const MODEL_ID = "deepseek-v4.1-flash-abliterated";
const KEY = "ul-test-0123456789abcdef";
let server, base, handler, requests;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = raw ? JSON.parse(raw) : null;
      const entry = { path: req.url, headers: req.headers, body };
      requests.push(entry);
      if (req.headers.authorization !== "Bearer " + KEY && !req.url.startsWith("/std")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error", code: "invalid_api_key" } }));
      }
      await handler(entry, res);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => { requests = []; handler = (_e, res) => reply(res, completion("ok")); });

const completion = (content, { tool_calls, model = MODEL_ID, usage, reasoning = "Je réfléchis brièvement." } = {}) => ({
  id: "chatcmpl-" + Math.random().toString(36).slice(2), object: "chat.completion", created: 1765300000, model,
  choices: [{ index: 0, message: { role: "assistant", content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(tool_calls ? { tool_calls } : {}) }, finish_reason: tool_calls ? "tool_calls" : "stop" }],
  usage: usage || { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 200 }, completion_tokens_details: { reasoning_tokens: 120 } }
});
const reply = (res, json, status = 200, headers = {}) => { res.writeHead(status, { "Content-Type": "application/json", "x-unlid-trace-id": "tr_" + requests.length, ...headers }); res.end(JSON.stringify(json)); };
const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

const unlid = (over = {}) => ({
  id: "unlid-dsv41-flash-abl", name: "DeepSeek V4.1 Flash · Abliterated (Unlid)", modelId: MODEL_ID, provider: "unlid",
  baseModel: "DeepSeek V4.1 Flash (1017)", method: "abliteration", classification: "abliterated", access: "PAID",
  verification: { status: "verified", verifiedAt: "2026-12-09" }, endpoint: base + "/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_UNLID",
  modalities: ["text"], toolCalling: true, contextWindow: 1048576, maxOutputTokens: 131072,
  pricing: { inputUsdPerM: 0.13, outputUsdPerM: 0.48, cachedInputUsdPerM: 0.02 },
  timeoutMs: 400, retries: 2, retryBaseMs: 5, requireIdentity: true, priority: 1, ...over
});
// Unlid is PAID: these tests exercise the paid path with an explicit, test-only budget opt-in
// and a durable (in-test) ledger. Default configuration (budget 0) refuses it — see omnia-budget tests.
// Atomic ledger double (atomic + transact): since V2, spend requires an atomic ledger.
const memKv = () => { const m = new Map(); let lock = Promise.resolve(); return { atomic: true, transact(fn) { const run = lock.then(() => fn()); lock = run.catch(() => {}); return run; }, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v) { m.set(k, v); } }; };
const PAID_OPT_IN = { OMNIA_PAID_ENDPOINTS_ENABLED: "true", OMNIA_DAILY_BUDGET: "5", OMNIA_MONTHLY_BUDGET: "20" };
const envOf = (models, extra = {}) => ({ OMNIA_PROVIDER_KEY_UNLID: KEY, OMNIA_MODEL_REGISTRY: JSON.stringify({ defaults: { text: "unlid-dsv41-flash-abl" }, models }), ...PAID_OPT_IN, OMNIA_LEDGER: memKv(), ...extra });

// 1 ─ realistic response parsing + cost
test("1 · parses a realistic Unlid completion: content, reasoning, usage details, cost, trace id", async () => {
  const env = envOf([unlid()]);
  const r = await completeAcross(env, candidates(env), { messages: [{ role: "user", content: "Bonjour" }], maxTokens: 500, temperature: 0.2 });
  assert.equal(r.ok, true);
  assert.equal(r.parsed.content, "ok");
  assert.equal(r.parsed.reasoning, "Je réfléchis brièvement.");
  assert.deepEqual(r.parsed.usage, { input: 1200, output: 300, cached: 200, reasoning: 120, reportedCostUsd: null });
  assert.equal(r.parsed.costUsd, 0.000278); // (1000×0.13 + 200×0.02 + 300×0.48) / 1e6
  assert.equal(r.traceId, "tr_1");
  const sent = requests[0];
  assert.equal(sent.path, "/v1/chat/completions");
  assert.equal(sent.headers.authorization, "Bearer " + KEY);
  assert.match(sent.headers["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.deepEqual({ model: sent.body.model, max_tokens: sent.body.max_tokens, stream: sent.body.stream }, { model: MODEL_ID, max_tokens: 500, stream: false });
  assert.equal(costOf({ input: 0, output: 0, cached: 0, reportedCostUsd: 0.5 }, unlid().pricing), 0.5, "provider-reported cost wins");
});

// 2–6 ─ tool loop with the real transport
test("2–6 · tool selection, argument validation, execution, results round-tripped, multi-step reasoning", async () => {
  const env = envOf([unlid()]);
  let step = 0;
  handler = (e, res) => {
    step++;
    if (step === 1) return reply(res, completion(null, { tool_calls: [call("c1", "plan_update", { steps: [{ title: "Calculer la surface", status: "doing" }] }), call("c2", "calculate", { expression: "48*1957" })] }));
    if (step === 2) return reply(res, completion("Je vérifie avec la moyenne.", { tool_calls: [call("c3", "calculate", "{\"expression\": 12}"), call("c4", "memory_forget", { id: "x" }), call("c5", "calculate", { expression: "(93936+40000)/2" })] }));
    return reply(res, completion("Volume 93 936 m³ ; moyenne 66 968 m³."));
  };
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "Calcule le volume puis la moyenne." }] });
  const events = [];
  const out = await drive(run, { env, emit: (e, d) => events.push({ e, d }), trace: [] });
  assert.equal(out.status, "done");
  assert.equal(out.answer, "Volume 93 936 m³ ; moyenne 66 968 m³.");
  // (2) tool selection: tools offered natively, only those the agent may use
  const offered = requests[0].body.tools.map((t) => t.function.name).sort();
  assert.deepEqual(offered, ["calculate", "memory_save", "memory_search", "plan_update", "task_create"].sort());
  assert.equal(requests[0].body.tool_choice, "auto");
  // (3) validation + permissions: bad args and an unauthorized tool are not executed
  const calls = events.filter((x) => x.e === "tool_call");
  assert.equal(calls.find((x) => x.d.id === "c3").d.invalid, "invalid_expression");
  assert.equal(calls.find((x) => x.d.id === "c4").d.denied, "tool_not_allowed_for_agent");
  // (4) execution
  const obs = Object.fromEntries(events.filter((x) => x.e === "observation").map((x) => [x.d.id, x.d]));
  assert.equal(obs.c2.result.result, 93936);
  assert.equal(obs.c5.result.result, 66968);
  // (5) results returned to the model with matching tool_call_id, in order
  const toolMsgs2 = requests[1].body.messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs2.map((m) => m.tool_call_id), ["c1", "c2"]);
  assert.match(toolMsgs2[1].content, /93936/);
  const assistantWithCalls = requests[1].body.messages.find((m) => m.role === "assistant" && m.tool_calls);
  assert.deepEqual(assistantWithCalls.tool_calls.map((c) => c.id), ["c1", "c2"]);
  assert.equal(assistantWithCalls.reasoning_content, undefined, "reasoning not replayed unless configured");
  const toolMsgs3 = requests[2].body.messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs3.map((m) => m.tool_call_id), ["c1", "c2", "c3", "c4", "c5"]);
  assert.match(toolMsgs3[2].content, /invalid_expression/);
  // (6) multi-step: three model calls, usage and cost accumulated
  assert.equal(requests.length, 3);
  assert.equal(run.usage.steps, 3);
  assert.equal(run.usage.tokens, 4500);
  assert.equal(run.usage.costUsd, 0.000834);
  assert.deepEqual(run.plan, [{ title: "Calculer la surface", status: "doing" }]);
});

test("reasoning can be replayed for providers that require it (opt-in)", async () => {
  const env = envOf([unlid({ replayReasoning: true })]);
  let n = 0;
  handler = (_e, res) => reply(res, ++n === 1 ? completion(null, { tool_calls: [call("c1", "calculate", { expression: "1+1" })], reasoning: "plan interne" }) : completion("2"));
  await drive(newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "1+1" }] }), { env, trace: [] });
  assert.equal(requests[1].body.messages.find((m) => m.tool_calls).reasoning_content, "plan interne");
});

// 7 ─ model unavailable
test("7 · model paused (503 model_paused): not retried, explicit unavailability", async () => {
  handler = (_e, res) => reply(res, { error: { message: "Model is paused", code: "model_paused" } }, 503);
  const env = envOf([unlid()]);
  const r = await callModel(env, { messages: [{ role: "user", content: "x" }] });
  assert.deepEqual({ ok: r.ok, error: r.error, detail: r.detail }, { ok: false, error: "compliant_models_unavailable", detail: "model_paused" });
  assert.equal(requests.length, 1);
});

// 8 ─ invalid API key
test("8 · invalid API key (401): one attempt, no retry, explicit error, key never echoed", async () => {
  const env = { ...envOf([unlid()]), OMNIA_PROVIDER_KEY_UNLID: "ul-wrong" };
  const r = await callModel(env, { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.ok, false);
  assert.equal(r.detail, "invalid_api_key");
  assert.equal(requests.length, 1);
  assert.doesNotMatch(JSON.stringify(r), /ul-wrong|ul-test/);
});

// 9 ─ timeout and retry
test("9 · timeout then success: retried with the SAME Idempotency-Key", async () => {
  let n = 0;
  handler = (_e, res) => { if (++n === 1) setTimeout(() => { try { reply(res, completion("trop tard")); } catch {} }, 700); else reply(res, completion("à temps")); };
  const env = envOf([unlid()]);
  const r = await callModel(env, { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.ok, true);
  assert.equal(r.message.content, "à temps");
  assert.deepEqual(r.attempts.map((a) => a.status), ["timeout", 200]);
  assert.equal(requests[0].headers["idempotency-key"], requests[1].headers["idempotency-key"]);
});

test("9b · 502 then 429 (retry-after) then success; long retry-after is not awaited", async () => {
  let n = 0;
  handler = (_e, res) => { n++; if (n === 1) return reply(res, { error: { message: "upstream failed" } }, 502); if (n === 2) return reply(res, { error: { message: "rate limited" } }, 429, { "retry-after": "0" }); reply(res, completion("ok")); };
  const env = envOf([unlid()]);
  const r = await callModel(env, { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.attempts.map((a) => a.code || a.status), ["upstream_error_502", "rate_limited", 200]);
  requests = [];
  handler = (_e, res) => reply(res, { error: { message: "slow down" } }, 429, { "retry-after": "120" });
  const t0 = Date.now();
  const r2 = await callModel(env, { messages: [{ role: "user", content: "x" }] });
  assert.equal(r2.detail, "rate_limited");
  assert.equal(requests.length, 1);
  assert.ok(Date.now() - t0 < 1000);
});

test("9c · budget exhaustion and insufficient balance are reported precisely", async () => {
  const env = envOf([unlid()]);
  handler = (_e, res) => reply(res, { error: { message: "Monthly budget reached", code: "key_budget_exceeded" } }, 429);
  assert.equal((await callModel(env, { messages: [{ role: "user", content: "x" }] })).detail, "key_budget_exceeded");
  handler = (_e, res) => reply(res, { error: { message: "Insufficient balance", balance_usd: 0 } }, 402);
  assert.equal((await callModel(env, { messages: [{ role: "user", content: "x" }] })).detail, "insufficient_balance");
  handler = (_e, res) => reply(res, { error: { message: "too long", code: "context_length_exceeded" } }, 400);
  const r = await callModel(env, { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.error, "context_length_exceeded");
});

// 10 ─ token and cost budgets
test("10 · token and cost budgets stop the loop", async () => {
  let n = 0;
  handler = (_e, res) => reply(res, completion(null, { tool_calls: [call("c" + ++n, "calculate", { expression: n + "+1" })], usage: { prompt_tokens: 45_000, completion_tokens: 1000 } }));
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  assert.equal((await drive(run, { env: envOf([unlid()]), trace: [] })).error, "token_budget_exhausted");
  assert.equal(requests.length, 2);
  requests = []; n = 0;
  handler = (_e, res) => reply(res, completion(null, { tool_calls: [call("d" + ++n, "calculate", { expression: n + "*2" })], usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.004 } }));
  const run2 = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  const out2 = await drive(run2, { env: envOf([unlid()], { OMNIA_RUN_MAX_COST_USD: "0.01" }), trace: [] });
  assert.equal(out2.error, "cost_budget_exhausted");
  assert.equal(run2.usage.costUsd, 0.012);
});

// 11 ─ never a standard model
test("11 · no standard-model fallback, even when the compliant model fails", async () => {
  const standard = { ...unlid(), id: "std", modelId: "gpt-standard", classification: "standard", endpoint: base + "/std/v1", priority: 0 };
  handler = (e, res) => reply(res, { error: { message: "Insufficient balance" } }, 402);
  const env = envOf([standard, unlid()]);
  const r = await callModel(env, { messages: [{ role: "user", content: "x" }], tools: [{ type: "function", function: { name: "calculate", parameters: { type: "object" } } }] });
  assert.equal(r.ok, false);
  assert.ok(requests.every((q) => !q.path.startsWith("/std")), "standard endpoint never contacted");
  assert.ok(requests.every((q) => q.body.model === MODEL_ID));
  const ev = []; // also through the chat route
  const res = await worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ messages: [{ role: "user", content: "x" }] }) }), { ...env, ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: { async get() { return []; }, async put() {} } });
  ev.push(await res.json());
  assert.equal(res.status, 502);
  assert.ok(requests.every((q) => !q.path.startsWith("/std")));
});

// 12 ─ identity
test("12 · strict provider identity: mismatches, missing identity and variants are rejected", () => {
  const m = unlid({ acceptedIdentities: ["deepseek-v4.1-flash-1017-abliterated"] });
  assert.equal(identityMatches(MODEL_ID, m), null);
  assert.equal(identityMatches("unlid/" + MODEL_ID.toUpperCase(), m), null, "the configured provider namespace is accepted");
  assert.equal(identityMatches("untrusted/" + MODEL_ID, m), "model_identity_mismatch", "arbitrary namespaces are rejected");
  assert.equal(identityMatches("proxy/" + MODEL_ID, m), "model_identity_mismatch", "unconfigured provider prefixes are rejected");
  assert.equal(identityMatches("deepseek-v4.1-flash-1017-abliterated", m), null, "explicit alias");
  assert.equal(identityMatches("deepseek-v4.1-flash-uncensored", m), "model_identity_mismatch");
  assert.equal(identityMatches(MODEL_ID + ":thinking", m), "model_identity_mismatch");
  assert.equal(identityMatches("deepseek-v4.1-flash-abliterated-fast", m), "model_identity_mismatch");
  assert.equal(identityMatches(undefined, m), "model_identity_missing");
  assert.equal(identityMatches(undefined, unlid({ requireIdentity: false })), null);
  assert.equal(parseCompletion(completion("x", { model: "gpt-4o" }), m).code, "model_identity_mismatch");
});

test("12b · identity mismatch over HTTP is never accepted as an answer", async () => {
  handler = (_e, res) => reply(res, completion("je suis un autre modèle", { model: "deepseek-v4.1-flash-uncensored" }));
  const r = await callModel(envOf([unlid()]), { messages: [{ role: "user", content: "x" }] });
  assert.equal(r.ok, false);
  assert.equal(r.detail, "model_identity_mismatch");
});

// Streaming through the Worker, and no key exposure
test("streaming: reasoning, content and tool_call deltas over SSE; usage and cost; key never sent to the client", async () => {
  handler = (_e, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "x-unlid-trace-id": "tr_stream" });
    const chunk = (delta, extra = {}) => res.write("data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", model: MODEL_ID, choices: [{ index: 0, delta, finish_reason: null }], ...extra }) + "\n\n");
    chunk({ role: "assistant", reasoning_content: "réflexion…" });
    chunk({ content: "Bonjour " }); chunk({ content: "Quentin." });
    res.write("data: " + JSON.stringify({ id: "c", model: MODEL_ID, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } }) + "\n\n");
    res.end("data: [DONE]\n\n");
  };
  const env = { ...envOf([unlid()]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: { async get() { return []; }, async put() {} } };
  const res = await worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "Salut" }] }) }), env);
  const text = await res.text();
  assert.match(text, /event: delta\ndata: {"text":"Bonjour "}/);
  const done = JSON.parse(/event: done\ndata: (.+)/.exec(text)[1]);
  assert.deepEqual(done.usage, { input: 100, output: 10, cached: 0, reasoning: 0, costUsd: 0.000018 });
  assert.equal(requests[0].body.stream, true);
  assert.deepEqual(requests[0].body.stream_options, { include_usage: true });
  assert.doesNotMatch(text, new RegExp(KEY));
  const models = await (await worker.fetch(new Request("https://w.test/models", { headers: { Authorization: "Bearer t" } }), env)).text();
  assert.doesNotMatch(models, new RegExp(KEY));
  assert.match(models, /"routable":true/);
  assert.match(models, /"timeoutMs":400/);
});

test("streaming identity mismatch on the first chunk is rejected before any text reaches the client", async () => {
  handler = (_e, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: " + JSON.stringify({ model: "gpt-4o", choices: [{ delta: { content: "fuite" } }] }) + "\n\n"); res.end("data: [DONE]\n\n"); };
  const env = { ...envOf([unlid()]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", ARIA_MEMORY: { async get() { return []; }, async put() {} } };
  const text = await (await worker.fetch(new Request("https://w.test/chat", { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "Salut" }] }) }), env)).text();
  assert.doesNotMatch(text, /fuite/);
  assert.match(text, /event: error\ndata: {"error":"compliant_models_unavailable"/);
  assert.match(text, /model_identity_mismatch/);
});

// Staging tooling exercised against the same mock (no network, no real key)
import { probe } from "../scripts/omnia-unlid-probe.mjs";
import { smoke } from "../scripts/omnia-smoke.mjs";

// OpenRouter GET /key, mocked: explicit credit limit of 0 (the only value accepted by default).
const ZERO_LIMIT_KEY = { data: { label: "omnia-probe", limit: 0, limit_remaining: 0, limit_reset: null, usage: 0, is_free_tier: true } };
const withKey = (inner, key = ZERO_LIMIT_KEY, status = 200) => (e, res) => (e.path === "/v1/key" ? reply(res, key, status) : inner(e, res));

const realisticUnlid = (e, res) => {
  if (e.path === "/v1/models") return reply(res, { object: "list", data: [{ id: MODEL_ID, supports_tools: true, context_length: 1048576, available: true }] });
  const b = e.body;
  if (b.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: " + JSON.stringify({ model: MODEL_ID, choices: [{ delta: { reasoning_content: "Je raisonne.", content: "Bonjour" } }] }) + "\n\n"); res.write("data: " + JSON.stringify({ model: MODEL_ID, choices: [], usage: { prompt_tokens: 20, completion_tokens: 2 } }) + "\n\n"); return res.end("data: [DONE]\n\n"); }
  const last = b.messages.at(-1);
  if (b.tools && last.role !== "tool") return reply(res, completion(null, { tool_calls: [call("k1", "calculate", { expression: "48*1957" })] }));
  if (last.role === "tool") return reply(res, completion("Le résultat est 93936."));
  return reply(res, completion("OK"));
};

test("probe script: catalog, identity, tool round-trip, usage — never prints the key", async () => {
  handler = realisticUnlid;
  const lines = [];
  const out = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: PAID_OPT_IN, log: (l) => lines.push(l), timeoutMs: 2000 });
  assert.equal(out.ok, true, lines.join("\n"));
  assert.equal(out.results.length, 8);
  assert.doesNotMatch(lines.join("\n"), new RegExp(KEY));
  handler = (e, res) => e.path === "/v1/models" ? reply(res, { data: [] }) : reply(res, completion("OK", { model: "other-model" }));
  assert.equal((await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: PAID_OPT_IN, log: () => {}, timeoutMs: 2000 })).ok, false);
});

test("probe: provider-namespaced identity is accepted consistently in completion and stream", async () => {
  const ns = "unlid/" + MODEL_ID;
  handler = (e, res) => {
    if (e.path === "/v1/models") return realisticUnlid(e, res);
    if (e.body.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: " + JSON.stringify({ model: ns, choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }) + "\n\n"); return res.end("data: [DONE]\n\n"); }
    const last = e.body.messages.at(-1);
    if (e.body.tools && last.role !== "tool") return reply(res, completion(null, { model: ns, tool_calls: [call("k1", "calculate", { expression: "48*1957" })] }));
    return reply(res, completion(last.role === "tool" ? "Le résultat est 93936." : "OK", { model: ns }));
  };
  const lines = [];
  const out = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: PAID_OPT_IN, log: (l) => lines.push(l), timeoutMs: 2000 });
  assert.equal(out.ok, true, lines.join("\n"));
  const reasoning = out.results.find((r) => r.name === "stream reasoning delta");
  assert.equal(reasoning.ok, false, "no reasoning delta in this stream");
  assert.equal(reasoning.blocking, false, "unexposed reasoning is informational, never a failure");
  assert.match(lines.join("\n"), /INFO  stream reasoning delta/);
  handler = (e, res) => e.body?.stream ? (res.writeHead(200, { "Content-Type": "text/event-stream" }), res.write("data: " + JSON.stringify({ model: "proxy/" + MODEL_ID, choices: [{ delta: { content: "OK" } }] }) + "\n\n"), res.end("data: [DONE]\n\n")) : realisticUnlid(e, res);
  const bad = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: PAID_OPT_IN, log: () => {}, timeoutMs: 2000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.results.find((r) => r.name === "stream identity + content").ok, false, "untrusted namespace rejected in stream");
});

test("probe: truncated or malformed streams fail", async () => {
  handler = (e, res) => e.body?.stream ? (res.writeHead(200, { "Content-Type": "text/event-stream" }), res.end("data: " + JSON.stringify({ model: MODEL_ID, choices: [{ delta: { content: "Bonj" } }] }) + "\n\n")) : realisticUnlid(e, res);
  const cut = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: PAID_OPT_IN, log: () => {}, timeoutMs: 2000 });
  assert.equal(cut.ok, false);
  assert.equal(cut.results.find((r) => r.name === "stream termination").ok, false, "no [DONE] and no finish_reason");
  handler = (e, res) => e.body?.stream ? (res.writeHead(200, { "Content-Type": "text/event-stream" }), res.write("data: {not json\n\n"), res.write("data: " + JSON.stringify({ model: MODEL_ID, choices: [{ delta: { content: "OK" } }] }) + "\n\n"), res.end("data: [DONE]\n\n")) : realisticUnlid(e, res);
  const broken = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: PAID_OPT_IN, log: () => {}, timeoutMs: 2000 });
  assert.equal(broken.results.find((r) => r.name === "stream identity + content").ok, false, "malformed chunk detected");
});

test("probe: Unlid (PAID) is blocked by the Budget Guard without an explicit opt-in — zero request sent", async () => {
  handler = realisticUnlid;
  const lines = [];
  const out = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, log: (l) => lines.push(l), timeoutMs: 2000 });
  assert.equal(out.ok, false);
  assert.equal(out.blocked, true);
  assert.equal(out.reason, "paid_endpoints_disabled");
  assert.equal(requests.length, 0, "nothing reached the provider");
  assert.match(lines.join("\n"), /^BLOCKED/);
  const keyOnly = await probe({ baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, budgetEnv: { OMNIA_PAID_ENDPOINTS_ENABLED: "true" }, log: () => {}, timeoutMs: 2000 });
  assert.equal(keyOnly.reason, "budget_zero", "enabling paid endpoints without a budget is still refused");
  assert.equal(requests.length, 0);
});

test("probe: OpenRouter free target runs without any budget opt-in; tool calling not declared → INFO, not FAIL", async () => {
  // same OpenAI-compatible wire format, mocked; the catalog publishes an OpenRouter-style zero price
  handler = withKey((e, res) => e.path === "/v1/models" ? reply(res, { data: [{ id: MODEL_ID, pricing: { prompt: "0", completion: "0", request: "0" } }] }) : realisticUnlid(e, res));
  const lines = [];
  const out = await probe({ provider: "openrouter", baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, log: (l) => lines.push(l), timeoutMs: 2000 });
  assert.equal(out.ok, true, lines.join("\n"));
  const tool = out.results.find((r) => r.name === "native tool_call emitted");
  assert.deepEqual({ ok: tool.ok, blocking: tool.blocking }, { ok: false, blocking: false });
  assert.ok(requests.length > 0);
  assert.ok(out.results.find((r) => r.name === "free price confirmed by provider catalog").ok);
  assert.ok(out.results.find((r) => r.name === "key credit limit verified").ok);
  assert.equal(requests[0].path, "/v1/key", "the key limit is checked before anything else");
  assert.doesNotMatch(lines.join("\n"), new RegExp(KEY));
});

test("probe: a 'free' target whose catalog shows a price (or no price) is blocked before any inference", async () => {
  for (const pricing of [{ prompt: "0.0000002", completion: "0.0000009" }, undefined, { prompt: "0", completion: "0", image: "0.001" }]) {
    requests = [];
    handler = withKey((e, res) => e.path === "/v1/models" ? reply(res, { data: [{ id: MODEL_ID, ...(pricing ? { pricing } : {}) }] }) : realisticUnlid(e, res));
    const out = await probe({ provider: "openrouter", baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, log: () => {}, timeoutMs: 2000 });
    assert.deepEqual({ blocked: out.blocked, reason: out.reason }, { blocked: true, reason: "free_pricing_unconfirmed" }, JSON.stringify(pricing));
    assert.deepEqual(requests.map((r) => r.path), ["/v1/key", "/v1/models"], "only metadata was read; no completion sent");
  }
});

test("probe --single (cycle B): one catalog read + exactly ONE inference request, no retry; cost must be reported as 0", async () => {
  const freeCatalog = (e, res) => { if (e.path !== "/v1/models") return false; reply(res, { data: [{ id: MODEL_ID, pricing: { prompt: "0", completion: "0" } }] }); return true; };
  handler = withKey((e, res) => freeCatalog(e, res) || reply(res, completion("OK", { usage: { prompt_tokens: 9, completion_tokens: 1, cost: 0 } })));
  const lines = [];
  const out = await probe({ provider: "openrouter", single: true, baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, log: (l) => lines.push(l), timeoutMs: 2000 });
  assert.equal(out.ok, true, lines.join("\n"));
  assert.deepEqual(requests.map((r) => r.path), ["/v1/key", "/v1/models", "/v1/chat/completions"]);
  assert.equal(requests[2].body.stream, false);
  assert.equal(requests[2].body.max_tokens, 16);
  assert.equal(requests[2].body.tools, undefined);
  // a failing provider is NOT retried in single mode
  requests = [];
  handler = withKey((e, res) => freeCatalog(e, res) || reply(res, { error: { message: "busy" } }, 503));
  resetMemoryLedger(); // a new probe run is a new process: no lock carried over
  const failed = await probe({ provider: "openrouter", single: true, baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, log: () => {}, timeoutMs: 2000 });
  assert.equal(failed.ok, false);
  assert.equal(requests.filter((r) => r.path === "/v1/chat/completions").length, 1);
  // a non-zero or missing reported cost fails the probe
  for (const usage of [{ prompt_tokens: 9, completion_tokens: 1, cost: 0.00002 }, { prompt_tokens: 9, completion_tokens: 1 }]) {
    requests = [];
    handler = withKey((e, res) => freeCatalog(e, res) || reply(res, completion("OK", { usage })));
    resetMemoryLedger(); // a new probe run is a new process: no lock carried over
    const r = await probe({ provider: "openrouter", single: true, baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, log: () => {}, timeoutMs: 2000 });
    assert.equal(r.ok, false, JSON.stringify(usage));
    assert.equal(r.results.find((x) => x.name === "reported cost is exactly 0").ok, false);
  }
});

// ── E2 — key credit limit verified BEFORE any inference (mocked OpenRouter) ─────────
const freeModels = (e, res) => reply(res, { data: [{ id: MODEL_ID, pricing: { prompt: "0", completion: "0" } }] });
const orProbe = (extra = {}) => probe({ provider: "openrouter", single: true, baseUrl: base + "/v1", key: KEY, modelId: MODEL_ID, timeoutMs: 2000, ...extra });

test("E2: every missing, ambiguous, incorrect or unverifiable key limit blocks the probe — zero inference, key never printed", async () => {
  const cases = [
    [{ data: { limit: null, limit_remaining: null, usage: 0 } }, 200, "key_limit_absent"],
    [{ data: { usage: 0 } }, 200, "key_limit_absent"],
    [{ data: { limit: "0", limit_remaining: 0 } }, 200, "key_limit_ambiguous"],
    [{ data: { limit: -1, limit_remaining: 0 } }, 200, "key_limit_ambiguous"],
    [{ data: { limit: 0 } }, 200, "key_limit_ambiguous"],
    [{ data: { limit: 0.5, limit_remaining: 0.8 } }, 200, "key_limit_ambiguous"],
    [{ data: { limit: 0, limit_remaining: "0" } }, 200, "key_limit_ambiguous"],
    [{ data: { limit: 5, limit_remaining: 5 } }, 200, "key_limit_too_high"],
    [{ data: null }, 200, "key_limit_unverifiable"],
    [{ data: [] }, 200, "key_limit_unverifiable"],
    [{ error: { message: "No auth credentials found" } }, 401, "key_limit_unverifiable"],
    [{ error: { message: "boom" } }, 500, "key_limit_unverifiable"]
  ];
  for (const [key, status, reason] of cases) {
    requests = [];
    handler = withKey(freeModels, key, status);
    const lines = [];
    const out = await orProbe({ log: (l) => lines.push(l) });
    assert.deepEqual({ blocked: out.blocked, reason: out.reason }, { blocked: true, reason }, JSON.stringify(key));
    assert.deepEqual(requests.map((r) => r.path), ["/v1/key"], "nothing but /key was contacted: " + JSON.stringify(key));
    assert.doesNotMatch(lines.join("\n"), new RegExp(KEY));
  }
  // invalid JSON body
  requests = [];
  handler = (e, res) => { if (e.path === "/v1/key") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end("{pas du json"); } freeModels(e, res); };
  assert.equal((await orProbe({ log: () => {} })).reason, "key_limit_unverifiable");
  assert.deepEqual(requests.map((r) => r.path), ["/v1/key"]);
});

test("E2: network error or timeout on /key fails closed with no other request", async () => {
  const seen = [];
  const out = await probe({ provider: "openrouter", single: true, baseUrl: "https://openrouter.invalid/api/v1", key: KEY, modelId: MODEL_ID, log: () => {}, timeoutMs: 2000,
    fetchImpl: async (u) => { seen.push(String(u)); throw new TypeError("fetch failed"); } });
  assert.deepEqual({ blocked: out.blocked, reason: out.reason }, { blocked: true, reason: "key_limit_unverifiable" });
  assert.deepEqual(seen, ["https://openrouter.invalid/api/v1/key"]);
});

test("E2: the accepted maximum is 0 by default, configurable up to 1 USD; invalid settings fall back to 0", async () => {
  const run = async (limit, maxKeyLimitUsd) => { requests = []; handler = withKey((e, res) => e.path === "/v1/models" ? freeModels(e, res) : reply(res, completion("OK", { usage: { prompt_tokens: 9, completion_tokens: 1, cost: 0 } })), { data: { limit, limit_remaining: limit } }); return orProbe({ log: () => {}, maxKeyLimitUsd }); };
  assert.equal((await run(0.01)).reason, "key_limit_too_high", "default max is 0");
  const allowed = await run(0.01, "0.01");
  assert.equal(allowed.ok, true);
  assert.deepEqual(requests.map((r) => r.path), ["/v1/key", "/v1/models", "/v1/chat/completions"]);
  assert.equal((await run(5, "50")).reason, "key_limit_too_high", "max capped at 1 USD");
  assert.equal((await run(0.01, "beaucoup")).reason, "key_limit_too_high", "invalid max → 0");
  assert.equal((await run(0.01, "-3")).reason, "key_limit_too_high");
});

test("E1 (probe): a rejected response still reports the cost it carried — never 'absent' or 0 by assumption", async () => {
  for (const [usage, expected] of [[{ prompt_tokens: 9, completion_tokens: 1, cost: 0.3 }, /coût renvoyé : 0\.3/], [{ prompt_tokens: 9, completion_tokens: 1 }, /coût renvoyé : non renvoyé/]]) {
    requests = [];
    resetMemoryLedger(); // a new probe run is a new process: no lock carried over
    handler = withKey((e, res) => e.path === "/v1/models" ? freeModels(e, res) : reply(res, completion("OK", { model: "other/paid-model", usage })));
    const out = await orProbe({ log: () => {} });
    assert.equal(out.ok, false);
    const identity = out.results.find((r) => r.name === "single completion + strict identity");
    assert.match(identity.detail, /model_identity_mismatch \(modèle renvoyé : other\/paid-model\)/);
    const cost = out.results.find((r) => r.name === "reported cost is exactly 0");
    assert.equal(cost.ok, false);
    assert.match(cost.detail, expected);
    assert.equal(requests.filter((r) => r.path === "/v1/chat/completions").length, 1, "still exactly one inference, no retry, no fallback");
  }
});

test("smoke script passes against the Worker wired to the mock provider (staging rehearsal)", async () => {
  handler = realisticUnlid;
  const kv = () => { const m = new Map(); return { async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v, o) { m.set(k, v); m.set("__m:" + k, JSON.stringify(o?.metadata || {})); }, async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: JSON.parse(m.get("__m:" + name) || "{}") })) }; } }; };
  const env = { ...envOf([unlid({ timeoutMs: 3000 })]), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "staging-token", ARIA_MEMORY: kv(), OMNIA_RUNS: kv(), OMNIA_RUN_SECRET: "s".repeat(40) };
  const viaWorker = (url, init) => worker.fetch(new Request(url, init), env);
  const lines = [];
  const out = await smoke({ base: "https://aria-brain-staging.test", token: "staging-token", fetchImpl: viaWorker, log: (l) => lines.push(l) });
  assert.equal(out.ok, true, lines.join("\n"));
  assert.equal(out.results.length, 7);
  await assert.rejects(smoke({ base: "https://aria-brain.example.workers.dev", token: "x", fetchImpl: viaWorker, log: () => {} }), /staging/);
});

test("staging config: preflight refuses placeholders, dropped bindings, keys and wrong targets", async () => {
  const { checkConfig } = await import("../scripts/omnia-staging-preflight.mjs");
  const { readFileSync } = await import("node:fs");
  const cfg = JSON.parse(readFileSync(new URL("../wrangler.omnia-staging.json", import.meta.url), "utf8"));
  const live = [{ name: "ARIA_USERS", type: "kv_namespace" }, { name: "ARIA_MEMORY", type: "kv_namespace" }, { name: "ARIA_AUTHZ_DB", type: "d1" }, { name: "AI", type: "ai" }, { name: "ARIA_AUTH_MODE", type: "plain_text" }, { name: "OPENAI_API_KEY", type: "secret_text" }, { name: "ARIA_ACCESS_TOKEN", type: "secret_text" }];
  const shipped = checkConfig(cfg, live);
  assert.deepEqual(shipped.errors, ["identifiant à remplacer encore présent (OMNIA_RUNS, OMNIA_LEDGER)"], "only the KV ids to create are missing");
  assert.match(shipped.notes[0], /unlid-dsv41-flash-abl: non routable \(.*not_verified/);
  assert.match(shipped.notes[0], /provider_disabled/, "Unlid is disabled by default (cycle A)");
  assert.match(shipped.notes[0], /paid_endpoints_disabled/);
  assert.match(shipped.notes[1], /or-venice-uncensored: non routable \(not_verified[,)]/, "OpenRouter model is declared but awaits a real probe");
  const ready = JSON.parse(JSON.stringify(cfg));
  for (const b of ready.kv_namespaces) if (/REPLACE_WITH/.test(b.id)) b.id = "0123456789abcdef0123456789abcdef";
  assert.equal(checkConfig(ready, live).ok, true);
  assert.match(checkConfig(ready, [...live, { name: "SUPABASE_URL", type: "plain_text" }]).errors[0], /SUPABASE_URL/);
  assert.match(checkConfig({ ...ready, name: "aria-brain" }, live).errors[0], /aria-brain-staging/);
  const leaked = JSON.parse(JSON.stringify(ready)); leaked.vars.X = "ul-abcdefghijklmnop";
  assert.match(checkConfig(leaked, live).errors.join(), /clé API/);
  const reg = JSON.parse(ready.vars.OMNIA_MODEL_REGISTRY);
  assert.equal(reg.models[0].modelId, "deepseek-v4.1-flash-abliterated");
  assert.equal(reg.models[0].endpoint, "https://api.unlid.ai/v1");
  assert.equal(reg.models[0].apiKeySecret, "OMNIA_PROVIDER_KEY_UNLID");
  assert.equal(reg.models[0].access, "PAID");
  assert.equal(reg.providers.find((p) => p.id === "unlid").enabled, false);
  // The zero-budget policy is part of the deployable config, and relaxing it is refused.
  for (const [k, bad] of [["OMNIA_DAILY_BUDGET", "5"], ["OMNIA_MONTHLY_BUDGET", "1"], ["OMNIA_AUTO_TOPUP", "true"], ["OMNIA_PAID_ENDPOINTS_ENABLED", "true"], ["OMNIA_UNKNOWN_PRICE_ALLOWED", "true"], ["OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED", "true"]]) {
    const relaxed = JSON.parse(JSON.stringify(ready)); relaxed.vars[k] = bad;
    assert.match(checkConfig(relaxed, live).errors.join(), new RegExp(k), k);
  }
  const noLedger = JSON.parse(JSON.stringify(ready)); noLedger.kv_namespaces = noLedger.kv_namespaces.filter((b) => b.binding !== "OMNIA_LEDGER");
  assert.match(checkConfig(noLedger, live).errors.join(), /OMNIA_LEDGER absent/, "a durable ledger is mandatory for deployment");
  const sim = JSON.parse(JSON.stringify(ready)); sim.vars.OMNIA_SIMULATION = "true";
  assert.match(checkConfig(sim, live).errors.join(), /OMNIA_SIMULATION/);
  const paidRoutable = JSON.parse(JSON.stringify(ready)); const r2 = JSON.parse(paidRoutable.vars.OMNIA_MODEL_REGISTRY);
  r2.providers[0].enabled = true; r2.models[0].verification = { status: "verified", verifiedAt: "2026-12-10" }; paidRoutable.vars.OMNIA_MODEL_REGISTRY = JSON.stringify(r2);
  paidRoutable.vars.OMNIA_PAID_ENDPOINTS_ENABLED = "true"; paidRoutable.vars.OMNIA_DAILY_BUDGET = "1"; paidRoutable.vars.OMNIA_MONTHLY_BUDGET = "1";
  assert.match(checkConfig(paidRoutable, live).errors.join(), /modèle payant ou inconnu routable : unlid-dsv41-flash-abl/);
});
