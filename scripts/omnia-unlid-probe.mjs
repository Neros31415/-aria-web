// OMNIA — direct provider probe (no Worker involved). Verifies, with the real key:
//   1. the model is listed by GET /v1/models (and tool support if exposed)
//   2. a completion answers with the exact model identity
//   3. a native tool call round-trip works (calculate → tool result → answer)
//   4. streaming preserves model identity, delivers content deltas and terminates cleanly
//      (reasoning deltas are reported as INFO: a provider that does not expose reasoning
//      is not the same as a model that does not reason, so it never fails the probe)
//   5. usage is reported and cost is computed
// Usage: UNLID_API_KEY=ul-… node scripts/omnia-unlid-probe.mjs [--base https://api.unlid.ai/v1] [--model deepseek-v4.1-flash-abliterated]
// Never prints the key. Exit code 0 only if every blocking check passes.
import { completeAcross, identityMatches } from "../cloudflare/omnia-provider.mjs";

export async function probe({ baseUrl, key, modelId, provider = "unlid", fetchImpl = fetch, timeoutMs = 90_000, log = console.log }) {
  // provider must match the staging registry so identity rules are identical to production code paths
  const model = { id: "probe", provider, modelId, endpoint: baseUrl, apiKeySecret: "K", toolCalling: true, requireIdentity: true, timeoutMs, retries: 1, pricing: { inputUsdPerM: 0.13, outputUsdPerM: 0.48, cachedInputUsdPerM: 0.02 } };
  const env = { K: key };
  const results = [];
  const check = (name, ok, detail, { blocking = true } = {}) => {
    results.push({ name, ok, detail, blocking });
    log(`${ok ? "PASS" : blocking ? "FAIL" : "INFO"}  ${name}${detail ? " — " + detail : ""}`);
  };
  // 1. catalog
  try {
    const r = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/models", { headers: { Authorization: "Bearer " + key } });
    const data = await r.json().catch(() => null);
    const entry = data?.data?.find?.((m) => m.id === modelId);
    check("catalog lists model", r.ok && !!entry, r.ok ? (entry ? `supports_tools=${entry.supports_tools ?? "?"} available=${entry.available ?? "?"} context=${entry.context_length ?? "?"}` : "absent du catalogue") : "HTTP " + r.status);
  } catch (e) { check("catalog lists model", false, e.message); }
  // 2. identity
  const a = await completeAcross(env, [model], { messages: [{ role: "user", content: "Réponds uniquement : OK" }], maxTokens: 50, temperature: 0 }, { fetchImpl });
  check("completion + strict identity", a.ok, a.ok ? `model=${a.parsed.reportedModel} trace=${a.traceId}` : `${a.lastError || a.error}`);
  // 3. Streaming: validate HTTP, exact model identity, content and reasoning deltas.
  try {
    const r = await fetchImpl(baseUrl.replace(/\/+$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "Réponds brièvement et utilise ton raisonnement." }], max_tokens: 120, temperature: 0, stream: true, stream_options: { include_usage: true } }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const raw = await r.text();
    const dataLines = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean);
    const done = dataLines.includes("[DONE]");
    const payloads = dataLines.filter((line) => line !== "[DONE]");
    const chunks = payloads.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const malformed = payloads.length - chunks.length;
    const reported = chunks.map((chunk) => chunk.model).filter((value) => typeof value === "string");
    // same rule as the adapter: exact id, configured provider namespace or explicit alias
    const identityOk = reported.length > 0 && reported.every((value) => identityMatches(value, model) === null);
    const choices = chunks.flatMap((chunk) => chunk.choices || []);
    const deltas = choices.map((choice) => choice.delta || {});
    const contentOk = deltas.some((delta) => typeof delta.content === "string" && delta.content.length > 0);
    const reasoningOk = deltas.some((delta) => (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) || (typeof delta.reasoning === "string" && delta.reasoning.length > 0));
    const finish = choices.map((choice) => choice.finish_reason).find((v) => typeof v === "string") || null;
    check("stream identity + content", r.ok && identityOk && contentOk && malformed === 0, r.ok ? `chunks=${chunks.length} malformed=${malformed} model=${reported[0] || "missing"}` : "HTTP " + r.status);
    check("stream termination", r.ok && (done || !!finish), r.ok ? `[DONE]=${done} finish_reason=${finish ?? "none"}` : "HTTP " + r.status);
    check("stream reasoning delta", r.ok && reasoningOk, reasoningOk ? "reasoning delta present" : "no reasoning delta exposed by the provider (not proof of absent reasoning)", { blocking: false });
  } catch (e) {
    check("stream identity + content", false, e.message);
    check("stream termination", false, e.message);
    check("stream reasoning delta", false, e.message, { blocking: false });
  }
  // 4. tool round-trip
  const tools = [{ type: "function", function: { name: "calculate", description: "Évalue une expression arithmétique.", parameters: { type: "object", additionalProperties: false, properties: { expression: { type: "string" } }, required: ["expression"] } } }];
  const messages = [{ role: "system", content: "Utilise l'outil calculate pour tout calcul." }, { role: "user", content: "Combien font 48 × 1957 ? Utilise l'outil." }];
  const t1 = await completeAcross(env, [model], { messages, tools, maxTokens: 400, temperature: 0 }, { fetchImpl });
  const tc = t1.ok ? t1.parsed.toolCalls[0] : null;
  check("native tool_call emitted", !!tc && tc.name === "calculate", tc ? `${tc.name}(${tc.arguments})` : t1.ok ? "aucun appel d'outil" : t1.lastError);
  let usage = t1.ok ? t1.parsed.usage : null, cost = t1.ok ? t1.parsed.costUsd : null;
  if (tc) {
    messages.push({ role: "assistant", content: t1.parsed.content, tool_calls: [{ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] });
    messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({ result: 93936 }) });
    const t2 = await completeAcross(env, [model], { messages, tools, maxTokens: 400, temperature: 0 }, { fetchImpl });
    check("tool result round-trip", t2.ok && /93[\s., ]?936/.test(t2.parsed.content || ""), t2.ok ? (t2.parsed.content || "").slice(0, 80) : t2.lastError);
    if (t2.ok) { usage = t2.parsed.usage; cost = (cost || 0) + (t2.parsed.costUsd || 0); }
  }
  // 5. usage / cost
  check("usage reported", !!usage && usage.input > 0, usage ? `in=${usage.input} out=${usage.output} cached=${usage.cached} reasoning=${usage.reasoning} cost≈$${(cost ?? 0).toFixed(6)}` : "absent");
  return { ok: results.every((r) => r.ok || !r.blocking), results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
  const key = process.env.UNLID_API_KEY;
  if (!key) { console.error("UNLID_API_KEY manquant"); process.exit(2); }
  const out = await probe({ baseUrl: arg("--base", "https://api.unlid.ai/v1"), key, modelId: arg("--model", "deepseek-v4.1-flash-abliterated") });
  process.exit(out.ok ? 0 : 1);
}
