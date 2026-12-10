// OMNIA intelligence core (server side): routing, context management, tools, streaming.
// Provider-independent: every call goes to an OpenAI-compatible endpoint chosen
// from the compliant registry. No non-compliant fallback exists in this module.
import { candidates, loadRegistry, resolveSelection } from "./omnia-model-registry.mjs";
import { settle } from "./omnia-budget.mjs";
import { buildBody, costOf, identityMatches, normalizeUsage, requestModel } from "./omnia-provider.mjs";
import { redactSecrets, sanitizeProviderString } from "./omnia-secrets.mjs";

// ── Content & context ─────────────────────────────────────────────────────────
export const MAX_IMAGES = 2;
export const MAX_IMAGE_DATA_URL = 1_600_000; // ≈1.2 MB binary
const IMAGE_URL = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

/** Validates a user/assistant content value. Returns {ok, text, images} or {ok:false, error}. */
export function normalizeContent(content, role) {
  if (typeof content === "string") return { ok: true, text: content, images: 0 };
  if (role !== "user" || !Array.isArray(content) || !content.length || content.length > 6) return { ok: false, error: "invalid_message_content" };
  let text = "", images = 0;
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string") text += part.text;
    else if (part?.type === "image_url" && typeof part.image_url?.url === "string") {
      if (part.image_url.url.length > MAX_IMAGE_DATA_URL || !IMAGE_URL.test(part.image_url.url)) return { ok: false, error: "invalid_image" };
      images++;
    } else return { ok: false, error: "invalid_message_content" };
  }
  if (images > MAX_IMAGES) return { ok: false, error: "too_many_images" };
  if (!text.trim() && !images) return { ok: false, error: "invalid_message_content" };
  return { ok: true, text, images };
}

export function estimateTokens(content) {
  if (typeof content === "string") return Math.ceil(content.length / 3.5);
  if (Array.isArray(content)) return content.reduce((n, p) => n + (p.type === "text" ? Math.ceil(p.text.length / 3.5) : 850), 0);
  return 0;
}

/** Keep the system message and the most recent turns that fit the budget. */
export function fitContext(messages, budgetTokens) {
  const [system, ...rest] = messages;
  let used = estimateTokens(system.content);
  const kept = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const t = estimateTokens(rest[i].content);
    if (used + t > budgetTokens && kept.length) break;
    used += t; kept.unshift(rest[i]);
  }
  // A conversation must not start with an orphan assistant turn.
  while (kept.length > 1 && kept[0].role !== "user") kept.shift();
  return { messages: [system, ...kept], dropped: rest.length - kept.length, tokens: used };
}

// ── Tools ─────────────────────────────────────────────────────────────────────
// "client" tools are executed by the OMNIA app (UI/map state lives there);
// "server" tools are executed here. The model never gains new permissions.
const fn = (name, description, properties = {}, required = []) => ({ type: "function", function: { name, description, parameters: { type: "object", additionalProperties: false, properties, required } } });
export const TOOLS = {
  open_environment: { side: "client", def: fn("open_environment", "Ouvre un espace de l'application.", { env: { type: "string", enum: ["assistant", "lab", "command"] } }, ["env"]) },
  map_search_place: { side: "client", def: fn("map_search_place", "Centre la carte sur un lieu nommé et charge sa géométrie.", { query: { type: "string", maxLength: 120 } }, ["query"]) },
  map_set_view: { side: "client", def: fn("map_set_view", "Bascule la carte en vue 2D ou 3D.", { mode: { type: "string", enum: ["2d", "3d"] } }, ["mode"]) },
  map_select_buildings: { side: "client", def: fn("map_select_buildings", "Sélectionne des bâtiments visibles selon leur hauteur (mètres), éventuellement limités à la sélection courante.", { min_height: { type: "number" }, max_height: { type: "number" }, within_selection: { type: "boolean" } }) },
  map_isolate_selection: { side: "client", def: fn("map_isolate_selection", "Isole (détoure) la géométrie située dans la sélection et masque le reste.") },
  map_invert_selection: { side: "client", def: fn("map_invert_selection", "Inverse la sélection courante.") },
  map_measure_selection: { side: "client", def: fn("map_measure_selection", "Calcule l'aire, le périmètre et les statistiques de bâtiments de la sélection.") },
  map_clear_selection: { side: "client", def: fn("map_clear_selection", "Efface la sélection.") },
  task_create: { side: "client", def: fn("task_create", "Crée une tâche dans le gestionnaire de tâches de l'utilisateur.", { title: { type: "string", maxLength: 140 }, due: { type: "string", description: "Date ISO AAAA-MM-JJ facultative" } }, ["title"]) },
  memory_save: { side: "server", def: fn("memory_save", "Enregistre un fait durable que l'utilisateur a demandé de retenir.", { text: { type: "string", maxLength: 300 } }, ["text"]) }
};
export const toolDefs = (names = Object.keys(TOOLS)) => names.map((n) => TOOLS[n].def);

export function validateToolCall(name, args) {
  const tool = TOOLS[name];
  if (!tool) return { ok: false, error: "unknown_tool" };
  const schema = tool.def.function.parameters;
  if (!args || typeof args !== "object" || Array.isArray(args)) return { ok: false, error: "invalid_arguments" };
  for (const r of schema.required) if (!(r in args)) return { ok: false, error: "missing_" + r };
  const clean = {};
  for (const [k, v] of Object.entries(args)) {
    const spec = schema.properties[k];
    if (!spec) return { ok: false, error: "unexpected_" + k };
    if (spec.type === "string" && (typeof v !== "string" || (spec.maxLength && v.length > spec.maxLength) || (spec.enum && !spec.enum.includes(v)))) return { ok: false, error: "invalid_" + k };
    if (spec.type === "number" && !Number.isFinite(v)) return { ok: false, error: "invalid_" + k };
    if (spec.type === "boolean" && typeof v !== "boolean") return { ok: false, error: "invalid_" + k };
    clean[k] = v;
  }
  return { ok: true, args: clean, side: tool.side };
}

// ── Routing ───────────────────────────────────────────────────────────────────
const TOOL_HINT = /\b(carte|map|s[ée]lection|s[ée]lectionne|b[âa]timent|isole|d[ée]toure|aire|surface|3d|t[âa]che|rappel|m[ée]morise|retiens|souviens|ouvre|centre|zoom|laboratoire)\b/i;

export function analyzeRequest(messages) {
  const last = messages.filter((m) => m.role === "user").at(-1);
  const images = Array.isArray(last?.content) ? last.content.filter((p) => p.type === "image_url").length : 0;
  const text = typeof last?.content === "string" ? last.content : (last?.content || []).filter((p) => p.type === "text").map((p) => p.text).join(" ");
  return { needsVision: images > 0, wantsTools: TOOL_HINT.test(text), text };
}

/**
 * Pick compliant models for a request. Hard requirements (vision, context size)
 * filter; soft preferences (tool calling, mode affinity) only reorder.
 */
export function selectRoute(env, { requested, mode, needsVision, wantsTools, promptTokens }) {
  const modality = needsVision ? "vision" : "text";
  const reserve = 1024;
  // A requested model is pinned: it is the only candidate, or the request fails explicitly.
  const selection = resolveSelection(env, { modality, requested });
  if (selection.error) return { models: [], modality, selection: selection.mode, reasons: [selection.error], pinnedError: selection };
  let list = selection.models;
  const reasons = [];
  if (!list.length) return { models: [], modality, selection: selection.mode, reasons: [needsVision ? "no_compliant_vision_model" : "no_compliant_model"] };
  const fits = list.filter((m) => !Number.isFinite(m.contextWindow) || m.contextWindow >= promptTokens + reserve);
  if (!fits.length) reasons.push("context_trimmed");
  else list = fits;
  const score = (m) => (wantsTools && m.toolCalling ? -10 : 0) + (Array.isArray(m.modes) && m.modes.includes(mode) ? -5 : 0);
  list = list.map((m, i) => ({ m, i })).sort((a, b) => score(a.m) - score(b.m) || a.i - b.i).map((x) => x.m);
  return { models: list.slice(0, 3), modality, selection: selection.mode, requested: selection.requested, reasons };
}

export function contextBudget(model) {
  const cw = Number.isFinite(model?.contextWindow) ? model.contextWindow : 8192;
  return Math.max(1024, Math.min(cw, 128_000) - 1536);
}

// ── Streaming ─────────────────────────────────────────────────────────────────
/**
 * Parse an OpenAI-compatible SSE stream; yields {model, content?, toolCalls?, finish?, usage?}.
 * The upstream reader is ALWAYS released and cancelled when the consumer stops early (identity
 * rejection, client disconnect, error): the provider connection is closed, not left generating.
 * A stream that ends without `[DONE]` and without any finish_reason throws `stream_truncated`.
 */
export async function* readProviderStream(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "", finished = false, complete = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) { complete = true; break; }
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") { complete = true; finished = true; return; }
        let json; try { json = JSON.parse(data); } catch { continue; }
        const choice = json.choices?.[0];
        if (choice?.finish_reason) finished = true;
        yield { model: json.model, content: choice?.delta?.content || "", toolCalls: choice?.delta?.tool_calls || null, finish: choice?.finish_reason || null, usage: json.usage || null };
      }
    }
    if (!finished) throw new Error("stream_truncated");
  } finally {
    if (!complete) { try { await reader.cancel(); } catch {} }
    try { reader.releaseLock(); } catch {}
  }
}

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * Streams a chat turn to the client as SSE events:
 *   route {model, reasons, dropped} · delta {text} · tool {id, name, args, side, result?}
 *   done {usage, latencyMs, finish} · error {error, attempts}
 * Server-side tools are executed (max 2 rounds); client tools are forwarded to the app.
 * V5 guarantees: identity is verified on EVERY fragment of EVERY round; any rejection, timeout or
 * client disconnect aborts the upstream request at once; every reservation is settled exactly once
 * (violations block the model); no new provider request starts after the client has left.
 */
export function streamTurn(env, { messages, mode, requested, maxTokens, temperature, serverTools = {}, fetchImpl = fetch, timeoutMs = 45_000 }) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  let clientGone = false, abortCurrent = null;
  // The client cancelling its stream errors our writable side: abort the provider at once.
  writer.closed.catch(() => { clientGone = true; abortCurrent?.(); });
  const send = async (e, d) => {
    if (clientGone) throw Object.assign(new Error("client_gone"), { clientGone: true });
    try { await writer.write(enc.encode(redactSecrets(sse(e, d), env))); } // V7: scrubbed per event
    catch (err) { clientGone = true; abortCurrent?.(); throw Object.assign(new Error("client_gone"), { clientGone: true }); }
  };
  const close = async () => { try { await writer.close(); } catch {} };
  (async () => {
    const started = Date.now();
    const analysis = analyzeRequest(messages);
    const promptTokens = messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const route = selectRoute(env, { requested, mode, ...analysis, promptTokens });
    if (!route.models.length) {
      const p = route.pinnedError;
      await send("error", p ? { error: p.error, requested: p.requested, cause: p.cause, alternatives: p.alternatives, alternativesActivated: false, attempts: [] } : { error: route.reasons[0], attempts: [] });
      return close();
    }
    const attempts = [];
    const simulated = env?.OMNIA_SIMULATION === "true";
    let convo = null, previous = null;
    for (const model of route.models) {
      if (clientGone) return close(); // never start a provider request for nobody
      // Automatic mode only: every model change is traced to the client.
      if (previous) await send("switch", { from: previous, to: model.id, cause: attempts.at(-1)?.code || attempts.at(-1)?.status || "unavailable", selection: route.selection });
      previous = model.id;
      const fitted = fitContext(messages, contextBudget(model));
      const useTools = model.toolCalling === true;
      convo = fitted.messages.slice();
      let firstByte = false;
      // Per-round state, settled exactly once whatever happens.
      let req = null, usage = null, violation = null, reportedModel = null, settled = true, timer = null;
      const settleRound = async () => {
        if (settled) return; settled = true;
        const su = normalizeUsage(usage);
        await settle(env, req.reservation, { actualUsd: su ? (su.reportedCostUsd ?? costOf(su, model.pricing)) : null, violation, reportedModel });
      };
      try {
        for (let round = 0; round < 3; round++) {
          if (clientGone) throw Object.assign(new Error("client_gone"), { clientGone: true });
          // Transport (auth, retries before first byte, timeouts, error classes) is shared with non-streaming calls.
          req = await requestModel(env, model, buildBody(model, { messages: convo, tools: useTools ? toolDefs() : null, maxTokens, temperature, stream: true }), { fetchImpl });
          attempts.push(...req.attempts);
          if (!req.ok || !req.response.body) {
            try { req.response?.body?.cancel?.(); } catch {}
            if (firstByte) throw new Error("mid_stream_failure");
            throw Object.assign(new Error("provider_status"), { retry: req.error?.skipModel !== false, status: req.error?.code });
          }
          usage = null; violation = null; reportedModel = null; settled = !req.reservation;
          abortCurrent = () => req.abort();
          if (clientGone) { req.abort(); throw Object.assign(new Error("client_gone"), { clientGone: true }); }
          const res = req.response;
          timer = setTimeout(() => req.abort(), Number.isFinite(model.timeoutMs) ? model.timeoutMs : timeoutMs);
          if (round === 0) await send("route", { model: { id: model.id, name: model.name || model.id, provider: model.provider || null, classification: model.classification, toolCalling: useTools, modality: route.modality }, selection: route.selection, requested: route.requested || null, simulated, reasons: route.reasons, dropped: fitted.dropped, contextTokens: fitted.tokens });
          const calls = [];
          let text = "", finish = null;
          for await (const chunk of readProviderStream(res.body)) {
            if (chunk.usage) usage = chunk.usage;
            // Identity on EVERY fragment, before anything from it reaches the client.
            const bad = identityMatches(chunk.model, model);
            if (bad) {
              violation = bad;
              reportedModel = sanitizeProviderString(chunk.model, env);
              req.abort();
              throw Object.assign(new Error(bad), { retry: true });
            }
            if (chunk.content) { firstByte = true; text += chunk.content; await send("delta", { text: chunk.content }); }
            if (chunk.toolCalls) {
              firstByte = true;
              for (const tc of chunk.toolCalls) {
                const i = tc.index ?? 0;
                calls[i] ||= { id: tc.id || "call_" + i, name: "", args: "" };
                if (tc.id) calls[i].id = tc.id;
                if (tc.function?.name) calls[i].name += tc.function.name;
                if (tc.function?.arguments) calls[i].args += tc.function.arguments;
              }
            }
            if (chunk.finish) finish = chunk.finish;
          }
          clearTimeout(timer); timer = null; abortCurrent = null;
          await settleRound();
          const valid = calls.filter(Boolean);
          if (!valid.length) {
            attempts.push({ id: model.id, status: 200 });
            const u = normalizeUsage(usage);
            await send("done", { finish, usage: u ? { input: u.input, output: u.output, cached: u.cached, reasoning: u.reasoning, costUsd: costOf(u, model.pricing) } : null, latencyMs: Date.now() - started, attempts });
            return close();
          }
          // Tool calls
          convo.push({ role: "assistant", content: text || null, tool_calls: valid.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })) });
          let needsAnotherRound = false;
          for (const c of valid) {
            let args; try { args = JSON.parse(c.args || "{}"); } catch { args = null; }
            const check = validateToolCall(c.name, args);
            if (!check.ok) { await send("tool", { id: c.id, name: c.name, rejected: check.error }); convo.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify({ error: check.error }) }); needsAnotherRound = true; continue; }
            if (check.side === "server") {
              const handler = serverTools[c.name];
              const result = handler ? await handler(check.args) : { ok: false, error: "tool_unavailable" };
              await send("tool", { id: c.id, name: c.name, side: "server", args: check.args, result });
              convo.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify(result) });
              needsAnotherRound = true;
            } else {
              await send("tool", { id: c.id, name: c.name, side: "client", args: check.args });
              convo.push({ role: "tool", tool_call_id: c.id, content: JSON.stringify({ dispatched_to_app: true }) });
            }
          }
          if (!needsAnotherRound || round === 2) {
            attempts.push({ id: model.id, status: 200 });
            const u = normalizeUsage(usage);
            await send("done", { finish: "tool_calls", usage: u ? { input: u.input, output: u.output, cached: u.cached, reasoning: u.reasoning, costUsd: costOf(u, model.pricing) } : null, latencyMs: Date.now() - started, attempts });
            return close();
          }
        }
      } catch (err) {
        if (timer) clearTimeout(timer);
        try { req?.abort?.(); } catch {}
        abortCurrent = null;
        await settleRound();
        if (err.clientGone || clientGone) return close();
        const identity = /^model_identity/.test(err.message);
        if (firstByte) { try { await send("error", { error: "stream_interrupted", cause: identity ? err.message : err.message === "stream_truncated" ? "stream_truncated" : err.name === "AbortError" ? "timeout" : "upstream_failure", attempts }); } catch {} return close(); }
        if (identity) attempts.push({ id: model.id, status: err.message });
        else if (err.message === "stream_truncated") attempts.push({ id: model.id, status: "stream_truncated" });
        else if (!attempts.some((a) => a.id === model.id)) attempts.push({ id: model.id, status: err.name === "AbortError" ? "timeout" : "unreachable" });
        if (err.retry === false) { try { await send("error", { error: "provider_error", status: err.status, attempts }); } catch {} return close(); }
        continue; // next compliant candidate only
      }
    }
    try { await send("error", route.selection === "pinned" ? { error: "requested_model_failed", requested: route.requested, cause: attempts.at(-1)?.code || attempts.at(-1)?.status || null, alternativesActivated: false, attempts } : { error: "compliant_models_unavailable", attempts }); } catch {}
    return close();
  })().catch(async () => { try { await send("error", { error: "internal_error" }); } catch {} await close(); });
  return readable;
}

// ── Agent profiles (orchestration preparation) ───────────────────────────────
// Declarative profiles: an orchestrator can delegate to them; each one is bound
// to compliant models by requirement, never by provider name.
export const AGENT_PROFILES = Object.freeze([
  { id: "conversation", label: "Assistant", tools: ["open_environment", "task_create", "memory_save"], requires: { modality: "text" } },
  { id: "map-analyst", label: "Analyste cartographique", tools: ["map_search_place", "map_set_view", "map_select_buildings", "map_isolate_selection", "map_invert_selection", "map_measure_selection", "map_clear_selection"], requires: { modality: "text", toolCalling: true } },
  { id: "vision", label: "Vision", tools: [], requires: { modality: "vision" } },
  { id: "planner", label: "Planification", tools: ["task_create"], requires: { modality: "text", minContext: 16000 } }
]);

export function describeAgents(env) {
  const { models } = loadRegistry(env);
  return AGENT_PROFILES.map((a) => {
    const eligible = candidates(env, { modality: a.requires.modality })
      .filter((m) => (!a.requires.toolCalling || m.toolCalling) && (!a.requires.minContext || (m.contextWindow || 0) >= a.requires.minContext));
    return { ...a, available: eligible.length > 0, models: eligible.map((m) => m.id), declaredModels: models.length };
  });
}
