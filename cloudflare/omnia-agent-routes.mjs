// OMNIA cognitive routes: POST /agent/run · POST /agent/continue · GET /agent/runs[/:id]
import { redactSecrets } from "./omnia-secrets.mjs";
import { AGENTS, LIMITS, drive, kvMemory, listRuns, needsSummary, newRun, persistRun, signState, summarize, SUMMARY, verifyState } from "./omnia-cognitive.mjs";

const SSE = (headers) => ({ ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });

export function isAgentRoute(pathname) { return pathname === "/agent/run" || pathname === "/agent/continue" || pathname === "/agent/runs" || /^\/agent\/runs\/[0-9a-f-]{36}$/.test(pathname); }

/**
 * deps: { json, headers, auth, readLimitedBody, authorizeMemoryOperation, validClientId, fetchImpl }
 */
export async function handleAgentRoute(req, env, url, deps) {
  const { json, headers, auth } = deps;
  const owner = auth.ownerId ? "u_" + auth.ownerId : "legacy";
  const runsKv = env.OMNIA_RUNS || null;

  if (req.method === "GET" && url.pathname === "/agent/runs") return json({ runs: await listRuns(runsKv, owner), persisted: !!runsKv });
  if (req.method === "GET" && url.pathname.startsWith("/agent/runs/")) {
    if (!runsKv) return json({ error: "run_journal_unavailable" }, 503);
    const rec = await runsKv.get(`run:${owner}:${url.pathname.split("/").pop()}`, "json");
    return rec ? json(rec) : json({ error: "not_found" }, 404);
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const body = await deps.readLimitedBody(req, 400_000);
  if (body.tooLarge) return json({ error: "request_too_large" }, 413);
  let data; try { data = JSON.parse(body.text || "null"); } catch { return json({ error: "invalid_json" }, 400); }
  if (!data || typeof data !== "object") return json({ error: "invalid_request" }, 400);

  // Memory: same consent + identity gates as /chat and /memory. On continuation the
  // consent/client binding comes from the signed state, never from the new request.
  const individualAuth = auth.mode === "individual";
  const canonical = individualAuth && auth.identitySource !== "session_kv";
  let ownerKey = null;
  const buildMemory = (memSrc) => {
    ownerKey = canonical ? "memory:v2:" + auth.ownerId : (!individualAuth && deps.validClientId(memSrc.clientId) ? "memory:v1:" + memSrc.clientId : null);
    const consent = memSrc.memoryConsent === true && (canonical || !individualAuth);
    return kvMemory({
      kv: env.ARIA_MEMORY, ownerKey, available: consent,
      reason: !consent ? "memory_disabled_by_user" : !ownerKey ? "memory_identity_unavailable" : "memory_storage_unavailable",
      authorizeWrite: individualAuth ? async () => { const d = await deps.authorizeMemoryOperation(env, auth.ownerId, "memory:own:write"); return d.ok ? null : d.error; } : null
    });
  };
  let memory;

  let run, clientResults = {}, approvals = {}, summaryEvent = null;
  if (url.pathname === "/agent/run") {
    const agent = typeof data.agent === "string" && AGENTS[data.agent] ? data.agent : "assistant";
    const autonomy = Number.isInteger(data.autonomy) && data.autonomy >= 1 && data.autonomy <= 5 ? data.autonomy : 2;
    if (!Array.isArray(data.messages) || !data.messages.length || data.messages.length > 40) return json({ error: "invalid_messages" }, 400);
    let total = 0;
    for (const m of data.messages) {
      if (!m || !["user", "assistant"].includes(m.role) || typeof m.content !== "string" || !m.content.trim() || m.content.length > 4000) return json({ error: "invalid_message" }, 400);
      total += m.content.length;
    }
    if (total > 60_000) return json({ error: "conversation_too_large" }, 413);
    if (data.messages.at(-1).role !== "user") return json({ error: "invalid_messages" }, 400);
    let messages = data.messages.map((m) => ({ role: m.role, content: m.content }));
    memory = buildMemory({ memoryConsent: data.memoryConsent === true, clientId: data.clientId });
    let summary = typeof data.summary === "string" ? data.summary.slice(0, 3000) : "";
    if (needsSummary(messages)) {
      const older = messages.slice(0, -SUMMARY.keepRecent);
      const s = await summarize(env, { previous: summary, messages: older, fetchImpl: deps.fetchImpl });
      if (s.ok) {
        summary = s.text; messages = messages.slice(-SUMMARY.keepRecent);
        while (messages.length > 1 && messages[0].role !== "user") messages.shift();
        summaryEvent = { text: summary, replaced: older.length };
        if (memory.available && env.ARIA_MEMORY) { try { await env.ARIA_MEMORY.put(ownerKey + ":summary", JSON.stringify({ text: summary, updatedAt: Date.now() })); summaryEvent.persisted = true; } catch { summaryEvent.persisted = false; } }
      } else summaryEvent = { error: s.error };
    }
    run = newRun({ owner, agent, autonomy, messages, summary, appState: data.appState, goal: messages.at(-1).content });
    run.mem = { memoryConsent: data.memoryConsent === true, clientId: deps.validClientId(data.clientId) ? data.clientId : null };
  } else {
    if (!env.OMNIA_RUN_SECRET) return json({ error: "run_secret_missing" }, 503);
    const v = await verifyState(data.state, env.OMNIA_RUN_SECRET, owner);
    if (!v.ok) return json({ error: v.error }, 400);
    run = v.run;
    memory = buildMemory(run.mem || {});
    run.expiresAt = Date.now() + LIMITS.stateTtlMs;
    if (data.results && typeof data.results === "object") for (const [id, r] of Object.entries(data.results).slice(0, 10)) {
      const str = JSON.stringify(r ?? null);
      clientResults[id] = str.length > 4000 ? { ok: r?.ok !== false, truncated: true, summary: str.slice(0, 4000) } : r;
    }
    if (data.approvals && typeof data.approvals === "object") for (const [id, a] of Object.entries(data.approvals).slice(0, 5)) approvals[id] = a === true ? true : false;
  }

  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter(), enc = new TextEncoder();
  const emit = (event, d) => writer.write(enc.encode(redactSecrets(`event: ${event}\ndata: ${JSON.stringify(d)}\n\n`, env))); // V7
  const trace = [];
  if (url.pathname === "/agent/continue" && runsKv) { try { const prior = await runsKv.get(`run:${owner}:${run.id}`, "json"); if (Array.isArray(prior?.trace)) trace.push(...prior.trace); } catch {} }
  (async () => {
    try {
      if (url.pathname === "/agent/run") await emit("run", { id: run.id, agent: run.rootAgent, autonomy: run.autonomy, limits: LIMITS, memory: memory.available ? "active" : memory.reason, journal: !!runsKv });
      else await emit("resume", { id: run.id, usage: run.usage });
      if (summaryEvent) await emit("summary", summaryEvent);
      const out = await drive(run, { env, emit, trace, memory, clientResults, approvals, fetchImpl: deps.fetchImpl, requested: typeof data.model === "string" ? data.model : undefined });
      if (out.status === "suspended") {
        if (!env.OMNIA_RUN_SECRET) { await emit("error", { error: "run_secret_missing", detail: "Les outils côté application et les confirmations nécessitent OMNIA_RUN_SECRET." }); await persistRun(runsKv, run, "failed", trace, { error: "run_secret_missing" }); }
        else { await emit("suspend", { kind: out.suspend.kind, calls: out.suspend.calls, state: await signState(run, env.OMNIA_RUN_SECRET), usage: run.usage }); await persistRun(runsKv, run, "suspended:" + out.suspend.kind, trace); }
      } else await persistRun(runsKv, run, out.status, trace, out.error ? { error: out.error } : { answer: out.answer?.slice(0, 2000) });
    } catch (e) {
      try { await emit("error", { error: "internal_error" }); } catch {}
    } finally { try { await writer.close(); } catch {} }
  })();
  return new Response(readable, { status: 200, headers: SSE(headers) });
}
