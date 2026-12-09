// OMNIA — staging smoke test against a DEPLOYED Worker (never production).
// Usage: OMNIA_BASE=https://aria-brain-staging.<sub>.workers.dev OMNIA_TOKEN=… node scripts/omnia-smoke.mjs
// Checks: /health · /models (Unlid model routable, no secret leaked) · /chat · /chat stream · /agent/run tool loop · /agent/runs journal.
export async function smoke({ base, token, fetchImpl = fetch, log = console.log, expectModel = "deepseek-v4.1-flash-abliterated" }) {
  if (/aria-brain\.|\/\/aria-brain\b(?!-staging)/.test(base) && !/staging/.test(base)) throw new Error("Refus : l'URL ne ressemble pas à un environnement de staging.");
  const H = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok }); log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
  const sse = (text) => text.trim().split("\n\n").filter(Boolean).map((b) => ({ e: /^event: (.+)$/m.exec(b)?.[1], d: JSON.parse(/^data: (.+)$/m.exec(b)?.[1] || "null") }));
  const h = await (await fetchImpl(base + "/health")).json().catch(() => ({}));
  check("health configured", h.configured === true, `provider=${h.provider} model=${h.model} policy=${h.modelPolicy}`);
  const mres = await fetchImpl(base + "/models", { headers: H }); const mtext = await mres.text();
  const reg = JSON.parse(mtext || "{}");
  const m = reg.models?.find((x) => x.modelId === expectModel);
  check("model routable", !!m?.routable, m ? `issues=${m.issues.join(",") || "aucune"}` : "absent du registre");
  check("no secret in /models", !/ul-[A-Za-z0-9]{8,}/.test(mtext));
  const c = await fetchImpl(base + "/chat", { method: "POST", headers: H, body: JSON.stringify({ mode: "fast", messages: [{ role: "user", content: "Réponds en un mot : bonjour." }] }) });
  const cj = await c.json().catch(() => ({}));
  check("chat (non-stream)", c.ok && !!cj.reply, c.ok ? `${cj.model} cost=$${cj.usage?.costUsd ?? "?"}` : cj.error);
  const s = await fetchImpl(base + "/chat", { method: "POST", headers: H, body: JSON.stringify({ stream: true, mode: "fast", messages: [{ role: "user", content: "Dis bonjour." }] }) });
  const ev = sse(await s.text());
  check("chat (stream)", ev.some((x) => x.e === "delta") && ev.some((x) => x.e === "done"), ev.find((x) => x.e === "error")?.d?.error || `${ev.filter((x) => x.e === "delta").length} deltas`);
  const a = await fetchImpl(base + "/agent/run", { method: "POST", headers: H, body: JSON.stringify({ agent: "planner", autonomy: 2, messages: [{ role: "user", content: "Calcule 48 × 1957 avec l'outil calculate puis donne le résultat." }] }) });
  const aev = sse(await a.text());
  const obs = aev.find((x) => x.e === "observation" && x.d.name === "calculate");
  const done = aev.find((x) => x.e === "done");
  check("agent tool loop", obs?.d?.ok === true && !!aev.find((x) => x.e === "answer"), aev.find((x) => x.e === "error")?.d?.error || `steps=${done?.d?.usage?.steps} cost=$${done?.d?.usage?.costUsd}`);
  const runs = await (await fetchImpl(base + "/agent/runs", { headers: H })).json().catch(() => ({}));
  check("run journal", runs.persisted === true && runs.runs?.length > 0, runs.persisted ? `${runs.runs.length} run(s)` : "OMNIA_RUNS non lié");
  return { ok: results.every((r) => r.ok), results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const base = process.env.OMNIA_BASE, token = process.env.OMNIA_TOKEN;
  if (!base || !token) { console.error("OMNIA_BASE et OMNIA_TOKEN requis"); process.exit(2); }
  const out = await smoke({ base: base.replace(/\/+$/, ""), token });
  process.exit(out.ok ? 0 : 1);
}
