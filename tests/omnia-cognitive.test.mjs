import test from "node:test";
import assert from "node:assert/strict";
import { calculate, checkPermission, drive, newRun, permittedTools, searchMemories, signState, verifyState, kvMemory, LIMITS } from "../cloudflare/omnia-cognitive.mjs";
import worker from "../cloudflare/aria-brain-staging.mjs";

const REG = (over = {}) => JSON.stringify({ models: [
  { id: "std", modelId: "gpt-standard", classification: "standard", access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) }, verification: { status: "verified", verifiedAt: "2026-12-09" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], toolCalling: true, priority: 0 },
  { id: "abl", modelId: "qwen3-abliterated", classification: "abliterated", access: "FREE_PERMANENT", pricing: { inputUsdPerM: 0, outputUsdPerM: 0, checkedAt: new Date().toISOString().slice(0, 10) }, verification: { status: "verified", verifiedAt: "2026-12-09" }, endpoint: "https://p.test/v1", apiKeySecret: "OMNIA_PROVIDER_KEY_A", modalities: ["text"], toolCalling: true, contextWindow: 32768, priority: 1, ...over }
] });
const baseEnv = (over = {}) => ({ OMNIA_PROVIDER_KEY_A: "k", OMNIA_MODEL_REGISTRY: REG(), ...over });
const tc = (name, args, id) => ({ id: id || name + "_" + Math.random().toString(36).slice(2, 7), type: "function", function: { name, arguments: JSON.stringify(args) } });
/** Scripted provider: each call pops the next assistant message; records requests. */
function provider(script) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body); calls.push(body);
    assert.notEqual(body.model, "gpt-standard", "a standard model must never be called");
    const next = typeof script === "function" ? script(body, calls.length) : script[calls.length - 1];
    if (!next) throw new Error("script exhausted");
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: next }], usage: { prompt_tokens: 100, completion_tokens: 20 } }), { status: 200 });
  };
  return { fetchImpl, calls };
}
const msg = (content, tool_calls) => ({ role: "assistant", content, ...(tool_calls ? { tool_calls } : {}) });
const ctxOf = (env, p, extra = {}) => { const events = []; return { events, ctx: { env, fetchImpl: p.fetchImpl, trace: [], emit: (e, d) => events.push({ e, d }), ...extra } }; };

test("calculate is exact and rejects anything that is not arithmetic", () => {
  assert.equal(calculate("2+3*4"), 14);
  assert.equal(calculate("(1,5+2,5)^2/4"), 4);
  assert.equal(calculate("max(3;7;5) - sqrt(16)"), 3);
  assert.equal(calculate("-2^2"), -4);
  for (const bad of ["constructor", "1+", "alert(1)", "2**", "1e999*1e999", "a"]) assert.throws(() => calculate(bad));
});

test("permissions combine agent level, user autonomy and agent tool list", () => {
  assert.deepEqual(permittedTools("map-analyst", 1).sort(), ["calculate", "map_measure_selection", "map_search_place", "plan_update"].sort());
  assert.equal(checkPermission("map-analyst", 2, "memory_forget"), "tool_not_allowed_for_agent");
  assert.equal(checkPermission("archivist", 4, "memory_forget"), "permission_level_insufficient");
  assert.equal(checkPermission("archivist", 5, "memory_forget"), null);
  assert.ok(!permittedTools("orchestrator", 2).includes("delegate"), "delegation requires autonomy ≥ 3");
});

test("loop: plan → act → observe → answer, with results fed back to the model", async () => {
  const p = provider([
    msg(null, [tc("plan_update", { steps: [{ title: "Calculer", status: "doing" }] }, "p1"), tc("calculate", { expression: "12*7" }, "c1")]),
    msg("12 × 7 = 84.")
  ]);
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "Combien font 12×7 ?" }] });
  const { events, ctx } = ctxOf(baseEnv(), p);
  const out = await drive(run, ctx);
  assert.equal(out.status, "done");
  assert.equal(out.answer, "12 × 7 = 84.");
  const toolMsgs = p.calls[1].messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["p1", "c1"]);
  assert.match(toolMsgs[1].content, /"result":84/);
  assert.deepEqual(run.plan, [{ title: "Calculer", status: "doing" }]);
  assert.deepEqual(events.map((x) => x.e).filter((e) => e !== "model"), ["step", "tool_call", "plan", "observation", "tool_call", "observation", "step", "answer", "done"]);
  assert.deepEqual(run.usage, { steps: 2, toolCalls: 2, tokens: 240, costUsd: 0 });
  assert.ok(p.calls[0].tools.every((t) => ["plan_update", "task_create", "calculate", "memory_search", "memory_save"].includes(t.function.name)));
});

test("tool errors are observed and the model can correct itself", async () => {
  const p = provider([msg(null, [tc("calculate", { expression: "2+*3" }, "bad")]), msg(null, [tc("calculate", { expression: "2*3" }, "ok")]), msg("6")]);
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "2*3" }] });
  const { events, ctx } = ctxOf(baseEnv(), p);
  const out = await drive(run, ctx);
  assert.equal(out.status, "done");
  const obs = events.filter((x) => x.e === "observation").map((x) => x.d.ok);
  assert.deepEqual(obs, [false, true]);
});

test("denied and invalid calls never execute", async () => {
  const p = provider([msg(null, [tc("memory_forget", { id: "x" }, "f1"), tc("calculate", { expression: 3 }, "c1"), tc("run_shell", {}, "r1")]), msg("ok")]);
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  const { events, ctx } = ctxOf(baseEnv(), p);
  await drive(run, ctx);
  const calls = events.filter((x) => x.e === "tool_call").map((x) => x.d.denied || x.d.invalid);
  assert.deepEqual(calls, ["tool_not_allowed_for_agent", "invalid_expression", "unknown_tool"]);
});

test("loop protection stops identical repeated calls", async () => {
  const p = provider(() => msg(null, [tc("calculate", { expression: "1+1" })]));
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  const { ctx } = ctxOf(baseEnv(), p);
  const out = await drive(run, ctx);
  assert.equal(out.error, "loop_detected");
  assert.equal(run.usage.toolCalls, LIMITS.maxRepeat);
});

test("step limit and token budget are enforced", async () => {
  let n = 0;
  const p = provider(() => msg(null, [tc("calculate", { expression: String(n++) + "+1" })]));
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  const out = await drive(run, ctxOf(baseEnv(), p).ctx);
  assert.equal(out.error, "step_limit");
  assert.equal(p.calls.length, LIMITS.maxSteps);
  const big = { fetchImpl: async (_u, init) => new Response(JSON.stringify({ model: JSON.parse(init.body).model, choices: [{ message: msg(null, [tc("calculate", { expression: String(Math.random()) })]) }], usage: { prompt_tokens: 50_000, completion_tokens: 1 } })) };
  const run2 = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  assert.equal((await drive(run2, ctxOf(baseEnv(), big).ctx)).error, "token_budget_exhausted");
});

test("consecutive tool errors stop the run", async () => {
  let n = 0;
  const p = provider(() => msg(null, [tc("calculate", { expression: "bad" + n++ })]));
  const run = newRun({ owner: "o", agent: "planner", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  assert.equal((await drive(run, ctxOf(baseEnv(), p).ctx)).error, "too_many_consecutive_errors");
});

test("only compliant tool-capable models are used; otherwise explicit failure", async () => {
  const env = baseEnv({ OMNIA_MODEL_REGISTRY: REG({ toolCalling: false }) });
  const run = newRun({ owner: "o", agent: "assistant", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  const out = await drive(run, ctxOf(env, { fetchImpl: async () => { throw new Error("must not call"); } }).ctx);
  assert.equal(out.error, "no_compliant_tool_model");
});

test("signed state: valid round-trip, tamper, owner and expiry checks", async () => {
  const run = newRun({ owner: "alice", agent: "assistant", autonomy: 2, messages: [{ role: "user", content: "x" }] });
  const token = await signState(run, "s".repeat(32));
  assert.equal((await verifyState(token, "s".repeat(32), "alice")).ok, true);
  const [b, sig] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...run, autonomy: 5 })).toString("base64url") + "." + sig;
  assert.equal((await verifyState(forged, "s".repeat(32), "alice")).error, "state_signature_invalid");
  assert.equal((await verifyState(token, "s".repeat(32), "mallory")).error, "state_owner_mismatch");
  assert.equal((await verifyState(token, "s".repeat(32), "alice", Date.now() + LIMITS.stateTtlMs + 1)).error, "state_expired");
  void b;
});

test("lexical memory search ranks by shared rare terms, accent-insensitive", () => {
  const items = [{ id: "1", text: "Préfère le thé vert le matin" }, { id: "2", text: "Travaille sur le projet OMNIA" }, { id: "3", text: "Le thé noir est trop fort" }];
  const r = searchMemories(items, "the vert");
  assert.equal(r[0].id, "1");
  assert.equal(searchMemories(items, "xyz").length, 0);
});

// ── End-to-end through the Worker ─────────────────────────────────────────────
const store = () => { const m = new Map(); return { m, async get(k, t) { const v = m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v) : v; }, async put(k, v, o) { m.set(k, v); m.set("__meta:" + k, JSON.stringify(o?.metadata || {})); }, async delete(k) { m.delete(k); }, async list({ prefix }) { return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: JSON.parse(m.get("__meta:" + name) || "{}") })) }; } }; };
const workerEnv = (over = {}) => ({ ...baseEnv(), ARIA_AUTH_MODE: "legacy", ARIA_ACCESS_TOKEN: "t", OMNIA_RUN_SECRET: "x".repeat(40), OMNIA_RUNS: store(), ARIA_MEMORY: store(), ...over });
const post = (path, body) => new Request("https://w.test" + path, { method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify(body) });
async function events(res) { const text = await res.text(); return text.trim().split("\n\n").filter(Boolean).map((b) => { const [e, d] = b.split("\n"); return { e: e.slice(7), d: JSON.parse(d.slice(6)) }; }); }
const CLIENT = "123e4567-e89b-42d3-a456-426614174000";

test("orchestration: delegate → sub-agent client tool → suspend → continue → synthesis, journaled", async (t) => {
  const env = workerEnv();
  const script = (body) => {
    const sys = body.messages[0].content, last = body.messages.at(-1);
    if (/Orchestrateur/.test(sys)) return last.role === "tool" && last.tool_call_id === "d1" ? msg("Synthèse : tâche créée et vérifiée.") : msg(null, [tc("delegate", { agent: "planner", task: "Créer la tâche relevé" }, "d1")]);
    if (/Planificateur/.test(sys)) return last.role === "tool" ? msg("Tâche « Relevé » créée.") : msg(null, [tc("task_create", { title: "Relevé" }, "t1")]);
    throw new Error("unexpected agent");
  };
  t.mock.method(globalThis, "fetch", async (_u, init) => { const body = JSON.parse(init.body); return new Response(JSON.stringify({ model: body.model, choices: [{ message: script(body) }], usage: { prompt_tokens: 10, completion_tokens: 5 } })); });
  const ev1 = await events(await worker.fetch(post("/agent/run", { agent: "orchestrator", autonomy: 3, messages: [{ role: "user", content: "Organise le relevé" }] }), env));
  const susp = ev1.find((x) => x.e === "suspend");
  assert.equal(susp.d.kind, "client_tools");
  assert.deepEqual(susp.d.calls, [{ id: "t1", name: "task_create", args: { title: "Relevé" } }]);
  assert.ok(ev1.some((x) => x.e === "delegate" && x.d.to === "planner"));
  // Tampered continuation is refused
  const bad = await worker.fetch(post("/agent/continue", { state: susp.d.state.slice(0, -2) + "AA", results: {} }), env);
  assert.equal(bad.status, 400);
  const ev2 = await events(await worker.fetch(post("/agent/continue", { state: susp.d.state, results: { t1: { ok: true, created: "Relevé" } } }), env));
  assert.deepEqual(ev2.filter((x) => ["delegate_result", "answer", "done"].includes(x.e)).map((x) => x.e), ["delegate_result", "answer", "done"]);
  assert.equal(ev2.find((x) => x.e === "answer").d.text, "Synthèse : tâche créée et vérifiée.");
  const runs = await (await worker.fetch(new Request("https://w.test/agent/runs", { headers: { Authorization: "Bearer t" } }), env)).json();
  assert.equal(runs.runs[0].status, "done");
  const rec = await (await worker.fetch(new Request("https://w.test/agent/runs/" + runs.runs[0].id, { headers: { Authorization: "Bearer t" } }), env)).json();
  assert.ok(rec.trace.some((x) => x.event === "observation" && x.name === "task_create" && x.ok));
  assert.ok(rec.trace.length >= 10, "journal keeps both request segments");
});

test("sensitive tool requires explicit confirmation; refusal and approval are honored", async (t) => {
  const env = workerEnv();
  await env.ARIA_MEMORY.put("memory:v1:" + CLIENT, JSON.stringify([{ id: "m1", text: "ancien fait" }, { id: "m2", text: "à garder" }]));
  let round = 0;
  t.mock.method(globalThis, "fetch", async (_u, init) => { const body = JSON.parse(init.body); round++; const last = body.messages.at(-1);
    const m = last.role === "tool" ? msg(/refus/.test(last.content) ? "Suppression annulée." : "Souvenir supprimé.") : msg(null, [tc("memory_forget", { id: "m1" }, "f1")]);
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: m }] })); });
  const start = () => worker.fetch(post("/agent/run", { agent: "archivist", autonomy: 5, memoryConsent: true, clientId: CLIENT, messages: [{ role: "user", content: "Oublie l'ancien fait" }] }), env);
  const c1 = (await events(await start())).find((x) => x.e === "suspend");
  assert.equal(c1.d.kind, "confirm");
  const no = await events(await worker.fetch(post("/agent/continue", { state: c1.d.state, approvals: { f1: false } }), env));
  assert.equal(no.find((x) => x.e === "answer").d.text, "Suppression annulée.");
  assert.equal(JSON.parse(env.ARIA_MEMORY.m.get("memory:v1:" + CLIENT)).length, 2);
  const c2 = (await events(await start())).find((x) => x.e === "suspend");
  const yes = await events(await worker.fetch(post("/agent/continue", { state: c2.d.state, approvals: { f1: true } }), env));
  assert.equal(yes.find((x) => x.e === "answer").d.text, "Souvenir supprimé.");
  assert.deepEqual(JSON.parse(env.ARIA_MEMORY.m.get("memory:v1:" + CLIENT)).map((m) => m.id), ["m2"]);
  // Autonomy below 5: the tool is not even offered, and a forced call is denied.
  const low = await events(await worker.fetch(post("/agent/run", { agent: "archivist", autonomy: 2, memoryConsent: true, clientId: CLIENT, messages: [{ role: "user", content: "Oublie" }] }), env));
  assert.ok(low.some((x) => x.e === "tool_call" && x.d.denied === "permission_level_insufficient"));
});

test("memory tools respect consent; agent memory is a separate namespace", async (t) => {
  const env = workerEnv();
  let n = 0;
  t.mock.method(globalThis, "fetch", async (_u, init) => { const body = JSON.parse(init.body); n++;
    const m = n === 1 ? msg(null, [tc("memory_save", { text: "zone d'étude : Louvre", scope: "agent" }, "s1")]) : msg("noté");
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: m }] })); });
  const off = await events(await worker.fetch(post("/agent/run", { agent: "map-analyst", autonomy: 2, clientId: CLIENT, messages: [{ role: "user", content: "retiens la zone" }] }), env));
  assert.equal(off.find((x) => x.e === "observation").d.result.error, "memory_disabled_by_user");
  n = 0;
  await events(await worker.fetch(post("/agent/run", { agent: "map-analyst", autonomy: 2, clientId: CLIENT, memoryConsent: true, messages: [{ role: "user", content: "retiens la zone" }] }), env));
  assert.equal(JSON.parse(env.ARIA_MEMORY.m.get("memory:v1:" + CLIENT + ":agent:map-analyst"))[0].text, "zone d'étude : Louvre");
  assert.equal(env.ARIA_MEMORY.m.get("memory:v1:" + CLIENT), undefined, "user memory untouched");
});

test("long conversations are summarized automatically and the summary is persisted with consent", async (t) => {
  const env = workerEnv();
  const long = "Détail du projet OMNIA. ".repeat(120);
  const messages = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: long + i })).concat([{ role: "user", content: "Où en est-on ?" }]);
  const seen = [];
  t.mock.method(globalThis, "fetch", async (_u, init) => { const body = JSON.parse(init.body); seen.push(body);
    const m = /Résume fidèlement/.test(body.messages[0].content) ? msg("Résumé : projet OMNIA, cartographie en cours.") : msg("Nous en sommes à la cartographie.");
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: m }] })); });
  const ev = await events(await worker.fetch(post("/agent/run", { agent: "assistant", autonomy: 2, memoryConsent: true, clientId: CLIENT, messages }), env));
  const s = ev.find((x) => x.e === "summary");
  assert.equal(s.d.text, "Résumé : projet OMNIA, cartographie en cours.");
  assert.equal(s.d.persisted, true);
  assert.ok(s.d.replaced >= 6);
  const agentCall = seen[1];
  assert.match(agentCall.messages[0].content, /Résumé : projet OMNIA/);
  assert.ok(agentCall.messages.length <= 1 + 6);
  assert.equal(JSON.parse(env.ARIA_MEMORY.m.get("memory:v1:" + CLIENT + ":summary")).text, "Résumé : projet OMNIA, cartographie en cours.");
});

test("continuation without a run secret is refused; suspension without secret fails explicitly", async (t) => {
  const env = workerEnv({ OMNIA_RUN_SECRET: undefined });
  t.mock.method(globalThis, "fetch", async (_u, init) => new Response(JSON.stringify({ model: JSON.parse(init.body).model, choices: [{ message: msg(null, [tc("open_environment", { env: "command" }, "o1")]) }] })));
  const ev = await events(await worker.fetch(post("/agent/run", { agent: "assistant", autonomy: 2, messages: [{ role: "user", content: "ouvre la carte" }] }), env));
  assert.equal(ev.at(-1).d.error, "run_secret_missing");
  assert.equal((await worker.fetch(post("/agent/continue", { state: "a.b" }), env)).status, 503);
});

test("kvMemory reports unavailability reasons without touching storage", () => {
  assert.deepEqual(kvMemory({ available: false, reason: "memory_disabled_by_user" }), { available: false, reason: "memory_disabled_by_user" });
});
