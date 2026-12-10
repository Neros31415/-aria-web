// OMNIA PWA — functional HUD, streaming assistant with tools, laboratory, command center.
// No credential is ever written to storage: the access token lives in memory only.

const $ = (id) => document.getElementById(id);
const DEFAULT_API = "https://aria-brain-staging.quentineros-sevesi.workers.dev";
const PREFS_KEY = "omnia.prefs.v1";
const THREAD_KEY = "omnia.thread.v1";
const TASKS_KEY = "omnia.tasks.v1";
const SUMMARY_KEY = "omnia.summary.v1";
// Random device identifier (not a credential) used to scope legacy-mode memory.
const CLIENT_ID = (() => { try { let id = localStorage.getItem("omnia.clientId"); if (!id) { id = crypto.randomUUID(); localStorage.setItem("omnia.clientId", id); } return id; } catch { return crypto.randomUUID(); } })();

const readObj = (key, fallback) => { try { return { ...fallback, ...(JSON.parse(localStorage.getItem(key)) ?? {}) }; } catch { return fallback; } };
const readArr = (key) => { try { const v = JSON.parse(localStorage.getItem(key)); return Array.isArray(v) ? v : []; } catch { return []; } };
const store = (key, v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} };

const state = {
  prefs: readObj(PREFS_KEY, { apiBase: DEFAULT_API, mode: "fast", model: null, introSeen: false, allowDeviceVoice: false, stream: true, memoryConsent: false, agent: "direct", autonomy: 2 }),
  summary: readObj(SUMMARY_KEY, { text: "", count: 0 }), media: null,
  token: null, health: null, registry: null, agents: null,
  thread: readArr(THREAD_KEY), tasks: readArr(TASKS_KEY),
  env: "assistant", busy: false, attachments: [], log: [],
  metrics: { requests: 0, errors: 0, latencies: [], tokensIn: 0, tokensOut: 0, lastRoute: null, dropped: 0 }
};
const savePrefs = () => store(PREFS_KEY, state.prefs);
// Images are kept in memory only (never persisted with the thread).
const saveThread = () => store(THREAD_KEY, state.thread.slice(-60).map(({ images, ...m }) => (images?.length ? { ...m, imageCount: images.length } : m)));
const saveTasks = () => { store(TASKS_KEY, state.tasks); renderTasks(); };

// ── Execution journal: real operations only ──
function logTask(entry) {
  state.log.unshift({ ...entry, at: new Date() });
  state.log.length = Math.min(state.log.length, 80);
  const ol = $("taskLog");
  ol.replaceChildren(...state.log.slice(0, 40).map((e) => {
    const li = document.createElement("li"); if (e.ok === false) li.className = "bad";
    const t = document.createElement("time"); t.textContent = e.at.toLocaleTimeString("fr-FR", { hour12: false });
    li.append(t, `${e.kind} · ${e.detail ?? ""}${e.ms != null ? " · " + e.ms + " ms" : ""}`);
    return li;
  }));
  renderSystem();
}

// ── Boot (each line is an actual check) ──
async function boot() {
  const first = !state.prefs.introSeen;
  const anim = startBootAnimation($("bootCanvas"));
  const line = (label) => { const li = document.createElement("li"); li.textContent = label + " "; const s = document.createElement("span"); s.textContent = "…"; li.append(s); $("bootLog").append(li); return (v, bad) => { s.textContent = v; if (bad) li.classList.add("bad"); }; };
  const done = () => { anim.stop(); $("boot").classList.add("out"); setTimeout(() => ($("boot").hidden = true), 650); $("app").hidden = false; state.prefs.introSeen = true; savePrefs(); startAmbient(); mapReady(); };
  $("bootSkip").onclick = done;
  if (!first) { setTimeout(done, 350); checkHealth(); return; }
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  await pause(700);
  line("NOYAU HORS LIGNE")("serviceWorker" in navigator ? "disponible" : "non supporté", !("serviceWorker" in navigator)); await pause(240);
  line("RÉSEAU")(navigator.onLine ? "en ligne" : "hors ligne", !navigator.onLine); await pause(240);
  const gl = !!document.createElement("canvas").getContext("webgl");
  line("MOTEUR 3D")(gl ? "WebGL prêt" : "WebGL indisponible", !gl); await pause(240);
  const brain = line("CERVEAU"); const h = await checkHealth();
  brain(h ? (h.configured ? "configuré" : "joignable · modèle conforme manquant") : "injoignable", !h || !h.configured); await pause(240);
  line("MODE")(isStandalone() ? "application installée" : "navigateur — Partager › Sur l'écran d'accueil");
  await pause(450);
  $("bootEnter").hidden = false; $("bootEnter").onclick = done; $("bootEnter").focus();
}
const isStandalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

function startBootAnimation(canvas) {
  const g = canvas.getContext("2d"); let raf = 0; const t0 = performance.now();
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const p = (1 + Math.sqrt(5)) / 2;
  const V = [[-1, p, 0], [1, p, 0], [-1, -p, 0], [1, -p, 0], [0, -1, p], [0, 1, p], [0, -1, -p], [0, 1, -p], [p, 0, -1], [p, 0, 1], [-p, 0, -1], [-p, 0, 1]];
  const E = []; for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) if (Math.abs(Math.hypot(...V[i].map((v, k) => v - V[j][k])) - 2) < 1e-6) E.push([i, j]);
  const frame = (now) => {
    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const t = reduce ? 0.6 : (now - t0) / 1000, grow = Math.min(1, t / 1.4);
    const cx = w / 2, cy = h * 0.4, R = Math.min(w, h) * 0.13 * (0.6 + 0.4 * grow);
    g.strokeStyle = "rgba(255,255,255,0.08)"; g.lineWidth = 1;
    for (let k = 1; k <= 3; k++) { g.beginPath(); g.ellipse(cx, cy, R * (1.4 + k * 0.45), R * (0.35 + k * 0.12), t * 0.1 * k, 0, Math.PI * 2 * grow); g.stroke(); }
    const a = t * 0.45, b = t * 0.3, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    const P = V.map(([x, y, z]) => { const x1 = x * ca - z * sa, z1 = x * sa + z * ca; const y1 = y * cb - z1 * sb, z2 = y * sb + z1 * cb; const s = 3.2 / (3.2 + z2 * 0.35); return [cx + x1 * R * 0.55 * s, cy + y1 * R * 0.55 * s, z2]; });
    E.forEach(([i, j], n) => { if (n / E.length > grow) return; const d = (P[i][2] + P[j][2]) / 2; g.strokeStyle = `rgba(255,255,255,${0.25 + 0.35 * (1 - (d + 1.9) / 3.8)})`; g.beginPath(); g.moveTo(P[i][0], P[i][1]); g.lineTo(P[j][0], P[j][1]); g.stroke(); });
    g.fillStyle = "#fff"; P.forEach(([x, y, z]) => { if (z < 0) g.fillRect(x - 1, y - 1, 2, 2); });
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return { stop: () => cancelAnimationFrame(raf) };
}

// Ambient layer: faint perspective grid behind translucent panels (≈20 fps, paused when hidden).
function startAmbient() {
  const c = $("ambient"), g = c.getContext("2d");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return draw(0);
  let last = 0;
  const loop = (now) => { if (!document.hidden && now - last > 50) { last = now; draw(now / 1000); } requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  function draw(t) {
    const w = innerWidth, h = innerHeight, dpr = Math.min(devicePixelRatio || 1, 2);
    if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const hy = h * 0.42; g.lineWidth = 1;
    for (let i = 0; i < 18; i++) { const z = ((i + (t * 0.25) % 1) / 18) ** 2; const y = hy + z * (h - hy); g.strokeStyle = `rgba(255,255,255,${0.015 + z * 0.05})`; g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    for (let i = -12; i <= 12; i++) { g.strokeStyle = "rgba(255,255,255,0.03)"; g.beginPath(); g.moveTo(w / 2 + i * 6, hy); g.lineTo(w / 2 + i * w * 0.18, h); g.stroke(); }
  }
}

// ── Brain API ──
const base = () => state.prefs.apiBase.replace(/\/+$/, "");
const authHeaders = (extra = {}) => ({ ...extra, ...(state.token ? { Authorization: "Bearer " + state.token } : {}) });
async function api(path, init = {}) {
  const headers = authHeaders(init.headers || {});
  if (init.body) headers["Content-Type"] = "application/json";
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), init.timeout || 60_000);
  try {
    const res = await fetch(base() + path, { ...init, headers, signal: ctrl.signal, cache: "no-store" });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  } finally { clearTimeout(timer); }
}

/** POST /chat with stream:true and dispatch SSE events. */
async function streamChat(payload, handlers, { attachments = false, signal } = {}) {
  const headers = authHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" });
  if (attachments) headers["X-Omnia-Attachments"] = "1";
  const res = await fetch(base() + "/chat", { method: "POST", headers, body: JSON.stringify({ ...payload, stream: true }), signal, cache: "no-store" });
  if (!res.ok || !res.body) { const data = await res.json().catch(() => ({})); handlers.error?.({ error: data.error || "http_" + res.status, status: res.status }); return; }
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
      if (!ev || !data) continue;
      let parsed; try { parsed = JSON.parse(data); } catch { continue; }
      await handlers[ev]?.(parsed);
    }
  }
}

async function checkHealth() {
  setHud("hudLinkV", "…", "wait");
  const t0 = performance.now();
  try {
    const r = await api("/health", { timeout: 8000 });
    state.health = r.ok ? r.data : null;
    logTask({ kind: "brain.health", ok: r.ok, detail: r.ok ? (r.data.configured ? "configuré" : "non configuré") : "HTTP " + r.status, ms: Math.round(performance.now() - t0) });
  } catch { state.health = null; logTask({ kind: "brain.health", ok: false, detail: navigator.onLine ? "injoignable" : "hors ligne" }); }
  renderHud();
  if (state.token) await Promise.all([loadRegistry(), loadAgents(), loadMedia()]);
  return state.health;
}
async function loadRegistry() {
  try {
    const r = await api("/models", { timeout: 8000 });
    state.registry = r.ok ? r.data : null;
    logTask({ kind: "models.registry", ok: r.ok, detail: r.ok ? `${r.data.models.filter((m) => m.routable).length}/${r.data.models.length} routables` : "HTTP " + r.status });
  } catch { state.registry = null; }
  renderHud(); renderModels(); renderLab();
}
async function loadMedia() {
  try { const r = await api("/media/capabilities", { timeout: 8000 }); state.media = r.ok ? Object.fromEntries(r.data.media.map((m) => [m.kind, m])) : null; } catch { state.media = null; }
  renderLab();
}
async function loadAgents() {
  try { const r = await api("/agents", { timeout: 8000 }); state.agents = r.ok ? r.data.agents : null; } catch { state.agents = null; }
  renderLab();
}

// ── HUD ──
function setHud(id, text, cls) { const el = $(id); el.textContent = text; el.className = "v" + (cls ? " " + cls : ""); }
function routable(modality = "text") { return (state.registry?.models || []).filter((m) => m.routable && m.modalities.includes(modality)); }
function renderHud() {
  const h = state.health;
  if (!navigator.onLine) setHud("hudLinkV", "hors ligne", "bad");
  else if (!h) setHud("hudLinkV", "injoignable", "bad");
  else if (!state.token) setHud("hudLinkV", "jeton requis", "wait");
  else setHud("hudLinkV", h.configured ? "opérationnel" : "partiel", h.configured ? "ok" : "bad");
  const r = state.metrics.lastRoute;
  const chosen = routable().find((m) => m.id === state.prefs.model) || routable()[0];
  if (state.busy && r) setHud("hudModelV", r.name, "wait");
  else if (chosen) setHud("hudModelV", chosen.name, "ok");
  else if (h?.model) setHud("hudModelV", h.model, "ok");
  else setHud("hudModelV", h ? "aucun conforme" : "—", h ? "bad" : "");
  const open = state.tasks.filter((t) => !t.done).length;
  setHud("hudTaskV", state.busy ? "réponse…" : String(open), state.busy ? "wait" : "");
  document.querySelector(".hud-meter").classList.toggle("busy", state.busy);
  $("voiceBtn").disabled = !voiceAvailable();
  renderSystem();
}
async function renderSystem() {
  const m = state.metrics, lat = m.latencies;
  const avg = lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null;
  let storage = "—";
  try { const e = await navigator.storage?.estimate?.(); if (e) storage = `${(e.usage / 1048576).toFixed(1)} / ${(e.quota / 1048576).toFixed(0)} Mo`; } catch {}
  const rows = [
    ["LIAISON", $("hudLinkV").textContent], ["MODÈLE ROUTÉ", m.lastRoute ? `${m.lastRoute.name} (${m.lastRoute.modality})` : "—"],
    ["OUTILS MODÈLE", m.lastRoute ? (m.lastRoute.toolCalling ? "oui" : "non") : "—"], ["REQUÊTES", m.requests], ["ERREURS", m.errors],
    ["LATENCE", lat.length ? `${lat.at(-1)} ms · moy. ${avg} ms` : "—"], ["TOKENS", `${m.tokensIn} ↑ · ${m.tokensOut} ↓`], ["CONTEXTE TRONQUÉ", m.dropped + " tours"],
    ["MODE", state.prefs.mode.toUpperCase()], ["STREAMING", state.prefs.stream ? "actif" : "désactivé"], ["MÉMOIRE SERVEUR", state.prefs.memoryConsent ? "consentie" : "désactivée"],
    ["RÉSEAU", navigator.onLine ? "en ligne" : "hors ligne"], ["AFFICHAGE", isStandalone() ? "application installée" : "navigateur"],
    ["SERVICE WORKER", navigator.serviceWorker?.controller ? "actif" : "inactif"], ["STOCKAGE", storage],
    ["WEBGL", map3d ? (map3d.unsupported ? "indisponible" : "actif") : "non chargé"], ["GÉOMÉTRIES", map ? map.features.length : 0],
    ["RELIEF", map3d?.terrain ? `${map3d.terrain.tiles}/${map3d.terrain.of} tuiles` : "—"], ["SESSION CARTE", state.lastPersist ? "sauvée " + new Date(state.lastPersist).toLocaleTimeString("fr-FR", { hour12: false }) : "—"],
    ["AGENT", state.prefs.agent], ["AUTONOMIE", state.prefs.autonomy], ["RÉSUMÉ CONVERSATION", state.summary.text ? `${state.summary.count} messages résumés` : "—"]
  ];
  $("sysList").replaceChildren(...rows.flatMap(([k, v]) => { const dt = document.createElement("dt"); dt.textContent = k; const dd = document.createElement("dd"); dd.textContent = v; return [dt, dd]; }));
}

// ── Assistant ──
function renderThread() {
  $("thread").replaceChildren();
  if (!state.thread.length) addBubble({ role: "sys", text: "OMNIA est prêt.\nÉcrivez, dictez, ou joignez une image. Touchez LIAISON en haut pour connecter le cerveau." });
  state.thread.forEach((m) => addBubble(m, false));
  $("thread").scrollTop = $("thread").scrollHeight;
}
function addBubble(m, scroll = true) {
  const a = document.createElement("article"); a.className = "msg " + m.role;
  const who = document.createElement("div"); who.className = "who"; who.textContent = { user: "VOUS", assistant: "OMNIA", sys: "SYSTÈME", err: "ERREUR" }[m.role];
  const body = document.createElement("div"); body.className = "body"; body.textContent = m.text;
  a.append(who, body);
  for (const src of m.images || []) { const img = document.createElement("img"); img.className = "att"; img.src = src; img.alt = "pièce jointe"; a.append(img); }
  if (m.imageCount && !m.images) { const n = document.createElement("div"); n.className = "meta"; n.textContent = `${m.imageCount} image(s) — non conservée(s) sur l'appareil`; a.append(n); }
  const acts = document.createElement("div"); acts.className = "actions"; a.append(acts);
  for (const act of m.actions || []) addAction(acts, act);
  const meta = document.createElement("div"); meta.className = "meta"; meta.textContent = m.meta || ""; a.append(meta);
  if (m.role === "assistant") {
    const tools = document.createElement("div"); tools.className = "tools";
    const copy = document.createElement("button"); copy.textContent = "COPIER"; copy.onclick = () => navigator.clipboard?.writeText(m.text).then(() => (copy.textContent = "COPIÉ"));
    const regen = document.createElement("button"); regen.textContent = "RÉGÉNÉRER"; regen.onclick = regenerate;
    tools.append(copy, regen);
    if (voiceAvailable() && "speechSynthesis" in window) { const say = document.createElement("button"); say.textContent = "LIRE"; say.onclick = () => speak(m.text); tools.append(say); }
    a.append(tools);
  }
  $("thread").append(a);
  if (scroll) $("thread").scrollTop = $("thread").scrollHeight;
  return { el: a, body, acts, meta };
}
function addAction(container, act) { const s = document.createElement("span"); s.className = "act" + (act.ok ? "" : " bad"); s.textContent = (act.ok ? "✓ " : "× ") + act.label; container.append(s); }

function appState() {
  const s = { environment: state.env, openTasks: state.tasks.filter((t) => !t.done).length };
  if (map) {
    const st = map.buildingStats();
    s.map = { view: map3d && !$("map3d").hidden ? "3d" : "2d", center: map.centerLonLat().map((v) => +v.toFixed(5)), loadedFeatures: map.features.length, selectionParts: map.region.length, selectedBuildings: map.selectedIds.size, isolated: map.isolate, buildingsInSelection: st.count };
  }
  return s;
}

async function send(text) {
  if (state.busy) return;
  if (text && handleLocalCommand(text)) return;
  if (!state.token) { openDialog("connection"); addBubble({ role: "sys", text: "Jeton d'accès requis pour joindre le cerveau. Il reste en mémoire uniquement." }); return; }
  const images = state.attachments.splice(0); renderAttachments();
  const msg = { role: "user", text, ...(images.length ? { images } : {}) };
  state.thread.push(msg); saveThread(); addBubble(msg);
  if (state.prefs.agent !== "direct" && !images.length) await runAgent(); else await ask();
}
function historyForServer() {
  const msgs = state.thread.filter((m) => m.role === "user" || m.role === "assistant").slice(-20);
  const lastUser = msgs.findLastIndex((m) => m.role === "user");
  return msgs.map((m, i) => {
    const text = (m.text || "").slice(0, 4000) || (m.images?.length ? "Analyse cette image." : "…");
    if (i === lastUser && m.images?.length) return { role: "user", content: [{ type: "text", text }, ...m.images.map((url) => ({ type: "image_url", image_url: { url } }))] };
    return { role: m.role, content: text };
  });
}
async function ask() {
  state.busy = true; renderHud();
  const view = addBubble({ role: "assistant", text: "" });
  view.el.querySelector(".tools").hidden = true;
  view.body.innerHTML = '<span class="caret"></span>';
  const messages = historyForServer();
  const hasImages = messages.some((m) => Array.isArray(m.content));
  const payload = { messages, mode: state.prefs.mode, model: state.prefs.model || undefined, memoryConsent: state.prefs.memoryConsent, clientId: CLIENT_ID, appState: appState() };
  const t0 = performance.now();
  state.metrics.requests++;
  let text = ""; const actions = []; let route = null, failed = null, usage = null;
  try {
    if (state.prefs.stream || hasImages) {
      await streamChat(payload, {
        route: (d) => { route = d.model; state.metrics.lastRoute = d.model; state.metrics.dropped = d.dropped; renderHud(); if (d.simulated) addAction(view.acts, { ok: false, label: "réponse SIMULÉE — aucun fournisseur contacté" }); },
        // Automatic mode only: a model change is always shown, never silent.
        switch: (d) => { const act = { ok: false, label: `modèle ${d.from} indisponible (${d.cause}) → ${d.to}` }; actions.push(act); addAction(view.acts, act); logTask({ kind: "route.switch", ok: false, detail: act.label }); },
        delta: (d) => { text += d.text; view.body.textContent = text; const c = document.createElement("span"); c.className = "caret"; view.body.append(c); $("thread").scrollTop = $("thread").scrollHeight; },
        tool: async (d) => {
          if (d.rejected) { const act = { ok: false, label: `${d.name} refusé (${d.rejected})` }; actions.push(act); addAction(view.acts, act); return; }
          const act = d.side === "server" ? { ok: !!d.result?.ok, label: `${d.name}${d.result?.ok ? "" : " : " + (d.result?.error || "échec")}` } : await executeTool(d.name, d.args);
          actions.push(act); addAction(view.acts, act);
          logTask({ kind: "tool." + d.name, ok: act.ok, detail: act.label });
        },
        done: (d) => { usage = d.usage; },
        error: (d) => { failed = d; }
      }, { attachments: hasImages });
    } else {
      const r = await api("/chat", { method: "POST", body: JSON.stringify(payload) });
      if (!r.ok) failed = r.data; else { text = r.data.reply; route = r.data.modelInfo; usage = r.data.usage; if (r.data.action === "open_visualization" && r.data.scene === "map") switchEnv("command"); }
    }
  } catch { failed = { error: navigator.onLine ? "network" : "offline" }; }
  const ms = Math.round(performance.now() - t0);
  if (failed && !text && !actions.length) {
    view.el.remove();
    state.metrics.errors++;
    const reason = {
      no_compliant_model: "Aucun modèle conforme vérifié n'est configuré. Rien n'a été envoyé à un autre modèle.",
      no_compliant_vision_model: "Aucun modèle de vision conforme n'est déclaré : l'image n'a été envoyée à aucun modèle.",
      compliant_models_unavailable: "Les modèles conformes ne répondent pas. Aucun repli vers un modèle standard.",
      unauthorized: "Jeton refusé.", offline: "Hors ligne. Le message reste dans l'historique ; RÉGÉNÉRER quand le réseau revient.",
      network: "Cerveau injoignable.", stream_interrupted: "Flux interrompu.",
      requested_model_unknown: `Le modèle demandé (${failed.requested}) n'existe pas dans le registre. Aucun autre modèle n'a été utilisé.`,
      requested_model_unavailable: `Le modèle demandé (${failed.requested}) est indisponible : ${(failed.cause || []).join(", ")}. Aucun autre modèle n'a été utilisé${failed.alternatives?.length ? " — disponibles : " + failed.alternatives.join(", ") : ""}.`,
      requested_model_failed: `Le modèle demandé (${failed.requested}) a échoué (${failed.cause || "erreur"}). Aucun remplacement automatique.`
    }[failed.error] || `Échec (${failed.error || failed.status})`;
    addBubble({ role: "err", text: reason });
    logTask({ kind: "chat", ok: false, detail: failed.error, ms });
  } else {
    state.metrics.latencies.push(ms); if (state.metrics.latencies.length > 50) state.metrics.latencies.shift();
    if (usage) { state.metrics.tokensIn += usage.input || 0; state.metrics.tokensOut += usage.output || 0; }
    const meta = `${route?.name || "?"} · ${state.prefs.mode.toUpperCase()} · ${ms} ms${failed ? " · flux interrompu" : ""}`;
    const m = { role: "assistant", text: text || (actions.length ? "" : "(réponse vide)"), actions, meta };
    state.thread.push(m); saveThread();
    view.body.textContent = m.text; view.meta.textContent = meta; view.el.querySelector(".tools").hidden = false;
    logTask({ kind: "chat", ok: !failed, detail: route?.id || "", ms });
  }
  state.busy = false; renderHud();
}
function regenerate() {
  while (state.thread.length && state.thread.at(-1).role !== "user") state.thread.pop();
  if (!state.thread.length) return;
  saveThread(); renderThread(); ask();
}

// ── Cognitive runs (/agent/run · /agent/continue) ──
const TRACE_LABEL = {
  step: (d) => `${d.agent} · étape ${d.n}`,
  plan: (d) => "plan : " + d.steps.map((x) => `${{ todo: "○", doing: "◐", done: "●", failed: "×" }[x.status]} ${x.title}`).join(" · "),
  delegate: (d) => `${d.from} → ${d.to} : ${d.task.slice(0, 80)}`,
  delegate_result: (d) => `${d.from} ↩ ${d.text.slice(0, 80)}`,
  tool_call: (d) => `${d.agent} ▸ ${d.name}${d.denied ? " refusé (" + d.denied + ")" : d.invalid ? " invalide (" + d.invalid + ")" : ""}`,
  observation: (d) => `${d.name} ${d.ok ? "✓" : "× " + (d.result?.error || "")}`,
  summary: (d) => d.text ? `résumé de ${d.replaced} messages${d.persisted ? " (mémorisé)" : ""}` : "résumé impossible : " + d.error,
  thought: (d) => d.text.slice(0, 120), yield: () => "pause (budget temps) · reprise automatique"
};
function conversationForServer() {
  const conv = state.thread.filter((m) => (m.role === "user" || m.role === "assistant") && m.text).map((m) => ({ role: m.role, content: m.text.slice(0, 4000) }));
  const fresh = conv.slice(Math.min(state.summary.count, Math.max(0, conv.length - 1)));
  while (fresh.length > 1 && fresh[0].role !== "user") fresh.shift();
  return { all: conv.length, messages: fresh.slice(-40) };
}
async function runAgent() {
  state.busy = true; renderHud();
  const view = addBubble({ role: "assistant", text: "" });
  view.el.querySelector(".tools").hidden = true;
  view.body.innerHTML = '<span class="caret"></span>';
  const trace = document.createElement("ol"); trace.className = "trace"; view.el.insertBefore(trace, view.acts);
  const line = (txt, cls = "") => { const li = document.createElement("li"); li.className = cls; li.textContent = txt; trace.append(li); $("thread").scrollTop = $("thread").scrollHeight; };
  const { all, messages } = conversationForServer();
  const t0 = performance.now(); state.metrics.requests++;
  let answer = "", failed = null, usage = null, runId = null, continuations = 0;
  const actions = [];
  let body = { agent: state.prefs.agent, autonomy: +state.prefs.autonomy, messages, summary: state.summary.text || undefined, memoryConsent: state.prefs.memoryConsent, clientId: CLIENT_ID, appState: appState(), model: state.prefs.model || undefined };
  let path = "/agent/run";
  for (;;) {
    let suspend = null;
    try {
      await sseRequest(path, body, {
        run: (d) => { runId = d.id; line(`exécution ${d.id.slice(0, 8)} · ${d.agent} · autonomie ${d.autonomy} · mémoire ${d.memory}`); },
        resume: (d) => line(`reprise · ${d.usage.steps} étapes, ${d.usage.toolCalls} outils`),
        summary: (d) => { line(TRACE_LABEL.summary(d), d.text ? "ok" : "bad"); if (d.text) { state.summary = { text: d.text, count: all - messages.length + d.replaced }; store(SUMMARY_KEY, state.summary); } },
        model: (d) => { state.metrics.lastRoute = { ...d.model, modality: "text", toolCalling: true }; state.metrics.dropped = d.dropped; if (d.usage) { state.metrics.tokensIn += d.usage.input || 0; state.metrics.tokensOut += d.usage.output || 0; } renderHud(); },
        answer: (d) => { answer = d.text; },
        done: (d) => { usage = d.usage; },
        error: (d) => { failed = d; },
        suspend: (d) => { suspend = d; },
        ...Object.fromEntries(["step", "plan", "delegate", "delegate_result", "tool_call", "observation", "thought", "yield"].map((e) => [e, (d) => { if (e === "tool_call" && d.side === "client") return; line(TRACE_LABEL[e](d), e === "plan" ? "plan" : e === "observation" ? (d.ok ? "ok" : "bad") : (d.denied || d.invalid ? "bad" : "")); logTask({ kind: "agent." + e, ok: !(d.denied || d.invalid || d.ok === false), detail: TRACE_LABEL[e](d).slice(0, 60) }); }]))
      });
    } catch { failed = { error: navigator.onLine ? "network" : "offline" }; }
    if (!suspend || failed) break;
    if (++continuations > 12) { failed = { error: "client_continuation_limit" }; break; }
    if (suspend.kind === "client_tools") {
      const results = {};
      for (const c of suspend.calls) {
        const r = await executeTool(c.name, c.args);
        results[c.id] = { ok: r.ok, label: r.label, ...(r.data ? { data: r.data } : {}) };
        actions.push(r); addAction(view.acts, r); line(`${c.name} (application) ${r.ok ? "✓" : "×"} ${r.label}`, r.ok ? "ok" : "bad");
        logTask({ kind: "tool." + c.name, ok: r.ok, detail: r.label });
      }
      body = { state: suspend.state, results }; path = "/agent/continue";
    } else if (suspend.kind === "confirm") {
      const c = suspend.calls[0];
      const approved = await askConfirm(view.el, `${c.name} ${JSON.stringify(c.args)}`);
      line(`confirmation ${c.name} : ${approved ? "autorisée" : "refusée"}`, approved ? "ok" : "bad");
      logTask({ kind: "agent.confirm", ok: approved, detail: c.name });
      body = { state: suspend.state, approvals: { [c.id]: approved } }; path = "/agent/continue";
    } else { body = { state: suspend.state }; path = "/agent/continue"; }
  }
  const ms = Math.round(performance.now() - t0);
  if (failed && !answer) {
    state.metrics.errors++;
    const reason = { no_compliant_tool_model: "Aucun modèle conforme capable d'utiliser des outils n'est configuré. Aucun repli vers un modèle standard.", run_secret_missing: "Le serveur n'a pas de secret d'exécution (OMNIA_RUN_SECRET) : impossible de suspendre/reprendre.", loop_detected: "Boucle détectée : exécution arrêtée.", step_limit: "Limite d'étapes atteinte.", token_budget_exhausted: "Budget de tokens épuisé.", too_many_consecutive_errors: "Trop d'erreurs consécutives : exécution arrêtée." }[failed.error] || `Échec (${failed.error})`;
    view.body.textContent = reason; view.el.classList.add("err");
    logTask({ kind: "agent.run", ok: false, detail: failed.error, ms });
  } else {
    const meta = `${state.prefs.agent} · ${usage ? `${usage.steps} étapes · ${usage.toolCalls} outils · ${usage.tokens} tokens · ` : ""}${ms} ms${runId ? " · " + runId.slice(0, 8) : ""}`;
    const m = { role: "assistant", text: answer, actions, meta };
    state.thread.push(m); saveThread();
    view.body.textContent = answer; view.meta.textContent = meta; view.el.querySelector(".tools").hidden = false;
    state.metrics.latencies.push(ms);
    logTask({ kind: "agent.run", ok: true, detail: runId?.slice(0, 8), ms });
  }
  state.busy = false; renderHud();
}
function askConfirm(container, label) {
  return new Promise((resolve) => {
    const box = document.createElement("div"); box.className = "confirm";
    const t = document.createElement("span"); t.textContent = "Action sensible : " + label;
    const yes = document.createElement("button"); yes.className = "yes"; yes.textContent = "AUTORISER";
    const no = document.createElement("button"); no.textContent = "REFUSER";
    const done = (v) => { box.remove(); resolve(v); };
    yes.onclick = () => done(true); no.onclick = () => done(false);
    box.append(t, yes, no); container.append(box);
    requestAnimationFrame(() => { box.scrollIntoView({ block: "end", behavior: "smooth" }); yes.focus({ preventScroll: true }); });
  });
}
/** Generic SSE POST used by agent runs. */
async function sseRequest(path, payload, handlers) {
  const res = await fetch(base() + path, { method: "POST", headers: authHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" }), body: JSON.stringify(payload), cache: "no-store" });
  if (!res.ok || !res.body) { const data = await res.json().catch(() => ({})); handlers.error?.({ error: data.error || "http_" + res.status }); return; }
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true }); let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
      if (!ev || !data) continue; let d; try { d = JSON.parse(data); } catch { continue; }
      await handlers[ev]?.(d);
    }
  }
}
async function loadRuns() {
  $("runsState").textContent = "…";
  try {
    const r = await api("/agent/runs", { timeout: 8000 });
    if (!r.ok) { $("runsState").textContent = "indisponible (" + (r.data.error || r.status) + ")"; return; }
    $("runsState").textContent = r.data.persisted ? `${r.data.runs.length} exécution(s)` : "journal serveur non configuré (OMNIA_RUNS)";
    $("runList").replaceChildren(...r.data.runs.map((x) => { const li = document.createElement("li"); const s = document.createElement("span"); s.textContent = `${x.agent} · ${x.goal || ""}`; const st = document.createElement("small"); st.textContent = x.status; li.append(s, st); li.onclick = () => showRun(x.id); return li; }));
  } catch { $("runsState").textContent = "injoignable"; }
}
async function showRun(id) {
  const r = await api("/agent/runs/" + id, { timeout: 8000 });
  if (!r.ok) return;
  $("runTrace").replaceChildren(...r.data.trace.map((e) => { const li = document.createElement("li"); if (e.ok === false || e.event === "error") li.className = "bad"; const t = document.createElement("time"); t.textContent = new Date(e.t).toLocaleTimeString("fr-FR", { hour12: false }); li.append(t, `${e.event} ${(TRACE_LABEL[e.event]?.(e) || e.error || "").slice(0, 100)}`); return li; }));
}

// ── Client tools (executed for real on app state) ──
async function executeTool(name, args) {
  try {
    switch (name) {
      case "open_environment": switchEnv(args.env); return { ok: true, label: "espace " + args.env };
      case "map_search_place": { switchEnv("command"); await mapLoaded; const n = await map.search(args.query); if (!n) return { ok: false, label: "lieu introuvable" }; const r = await map.loadVisible(); return { ok: true, label: "carte : " + n.split(",")[0] + (r.ok ? "" : " (géométrie non chargée)") }; }
      case "map_set_view": switchEnv("command"); await mapLoaded; return (await set3D(args.mode === "3d")) ? { ok: true, label: "vue " + args.mode.toUpperCase() } : { ok: false, label: "3D indisponible" };
      case "map_select_buildings": { await mapLoaded; const n = map.selectBuildings(args); switchEnv("command"); return { ok: true, label: `${n} bâtiment(s) sélectionné(s)`, data: { selected: n, loadedFeatures: map.features.length } }; }
      case "map_isolate_selection": await mapLoaded; switchEnv("command"); return map.setIsolate(true) === false ? { ok: false, label: "aucune sélection à isoler" } : { ok: true, label: "zone isolée" };
      case "map_invert_selection": await mapLoaded; return map.invert() ? { ok: true, label: "sélection inversée" } : { ok: false, label: "aucune sélection" };
      case "map_measure_selection": { await mapLoaded; const r = measureText(); return { ok: !!r, label: r || "aucune sélection", data: r ? { selection: map.region.length ? map.measures() : null, buildings: map.buildingStats() } : null }; }
      case "map_clear_selection": await mapLoaded; map.clearSelection(); return { ok: true, label: "sélection effacée" };
      case "task_create": addTask(args.title, args.due); return { ok: true, label: "tâche : " + args.title };
      default: return { ok: false, label: name + " non pris en charge" };
    }
  } catch (e) { return { ok: false, label: name + " : " + e.message }; }
}
function measureText() {
  if (!map.region.length && !map.selectedIds.size) return null;
  const m = map.measures(), b = map.buildingStats();
  const parts = [];
  if (map.region.length) parts.push(`aire ${fmtArea(m.area)}, périmètre ${fmtLen(m.perimeter)}`);
  parts.push(`${b.count} bâtiment(s), emprise ${fmtArea(b.footprint)}, volume ${fmtVol(b.volume)}, hauteur moy. ${b.avgHeight.toFixed(1)} m${b.estimatedHeights ? ` (${b.estimatedHeights} hauteurs estimées)` : ""}`);
  return parts.join(" · ");
}

// Deterministic local commands (text or voice), executed by the app itself.
function handleLocalCommand(text) {
  const t = text.toLowerCase().trim();
  // Only short, single-intent commands are handled locally; anything compound goes to the model.
  if (t.length > 70 || /\b(et|puis|ensuite|mais)\b|[,;?]/.test(t.replace(/^[^:]*:/, ""))) return false;
  const reply = (s, ok = true) => { const m = { role: "assistant", text: s, meta: "commande locale", actions: [] }; state.thread.push({ role: "user", text }, m); saveThread(); renderThread(); logTask({ kind: "command", ok, detail: t.slice(0, 40) }); };
  if (/^(ouvre|affiche) (le )?laboratoire/.test(t)) { switchEnv("lab"); reply("Laboratoire ouvert."); return true; }
  const task = text.match(/^(?:nouvelle t[âa]che|ajoute (?:une )?t[âa]che)\s*:?\s*(.+)$/i); if (task) { addTask(task[1].trim()); reply("Tâche ajoutée : " + task[1].trim()); return true; }
  if (!map) return false;
  if (/(passe|bascule|vue|mode) (en )?3d/.test(t)) { switchEnv("command"); set3D(true).then((ok) => reply(ok ? "Vue 3D activée." : "WebGL indisponible sur cet appareil.", ok)); return true; }
  if (/(passe|bascule|vue|mode) (en )?2d/.test(t)) { switchEnv("command"); set3D(false); reply("Vue 2D activée."); return true; }
  const sel = t.match(/s[ée]lectionne (?:les |tous les )?b[âa]timents(?: de)? (?:plus de|> ?|au-dessus de) (\d+(?:[.,]\d+)?) ?m/);
  if (sel) { const n = map.selectBuildings({ min_height: parseFloat(sel[1].replace(",", ".")), within_selection: /dans la s[ée]lection/.test(t) }); switchEnv("command"); reply(`${n} bâtiment(s) de plus de ${sel[1]} m sélectionné(s).`, n > 0); return true; }
  if (/(calcule|quelle est|mesure).*(aire|surface|volume)/.test(t)) { const r = measureText(); reply(r ? r[0].toUpperCase() + r.slice(1) + "." : "Aucune sélection active sur la carte.", !!r); return true; }
  if (/inverse(r)? la s[ée]lection/.test(t)) { reply(map.invert() ? "Sélection inversée (cadre visible)." : "Aucune sélection à inverser."); return true; }
  if (/(isole|d[ée]toure|supprime tout .*hors|retire tout .*hors)/.test(t)) { const ok = map.setIsolate(true) !== false; if (ok) switchEnv("command"); reply(ok ? "Géométrie isolée dans la sélection." : "Aucune sélection : dessinez une zone ou sélectionnez des bâtiments.", ok); return true; }
  if (/(efface|annule) la s[ée]lection/.test(t)) { map.clearSelection(); reply("Sélection effacée."); return true; }
  if (/(ouvre|montre|affiche).*(carte|map|commande)/.test(t)) { switchEnv("command"); reply("Centre de commande ouvert."); return true; }
  const go = t.match(/^(?:va|aller|centre(?:-toi)?|zoome?) (?:à|a|sur) (.+)$/); if (go) { switchEnv("command"); map.search(go[1]).then(async (n) => { if (n) await map.loadVisible(); reply(n ? "Carte centrée sur " + n + "." : "Lieu introuvable.", !!n); }).catch(() => reply("Recherche de lieu indisponible.", false)); return true; }
  return false;
}

// ── Attachments (resized on-device, memory only) ──
async function readImage(file, max = 1280) {
  if (!file.type.startsWith("image/")) throw new Error("format non pris en charge");
  const bmp = await createImageBitmap(file);
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  let q = 0.85, url = c.toDataURL("image/jpeg", q);
  while (url.length > 1_500_000 && q > 0.4) { q -= 0.15; url = c.toDataURL("image/jpeg", q); }
  return url;
}
function renderAttachments() {
  const bar = $("attachBar"); bar.hidden = !state.attachments.length;
  bar.replaceChildren(...state.attachments.map((src, i) => { const f = document.createElement("figure"); const im = document.createElement("img"); im.src = src; im.alt = ""; const b = document.createElement("button"); b.type = "button"; b.textContent = "×"; b.onclick = () => { state.attachments.splice(i, 1); renderAttachments(); }; f.append(im, b); return f; }));
}

// ── Voice (device engine, outside the compliant registry, opt-in) ──
function voiceAvailable() { return state.prefs.allowDeviceVoice && ("webkitSpeechRecognition" in window || "SpeechRecognition" in window); }
let recognizer = null;
function toggleVoice() {
  if (!voiceAvailable()) { openDialog("connection"); return; }
  if (recognizer) { recognizer.stop(); return; }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  recognizer = new SR(); recognizer.lang = "fr-FR"; recognizer.interimResults = true;
  $("voiceBtn").classList.add("live");
  recognizer.onresult = (e) => { $("prompt").value = [...e.results].map((r) => r[0].transcript).join(""); autosize(); };
  recognizer.onend = () => { $("voiceBtn").classList.remove("live"); recognizer = null; const v = $("prompt").value.trim(); if (v) { $("prompt").value = ""; autosize(); logTask({ kind: "voice", ok: true, detail: v.slice(0, 40) }); send(v); } };
  recognizer.onerror = (e) => logTask({ kind: "voice", ok: false, detail: e.error });
  recognizer.start();
}
function speak(text) { const u = new SpeechSynthesisUtterance(text); u.lang = "fr-FR"; speechSynthesis.cancel(); speechSynthesis.speak(u); }

// ── Tasks ──
function addTask(title, due) {
  state.tasks.unshift({ id: crypto.randomUUID(), title: String(title).slice(0, 140), due: /^\d{4}-\d{2}-\d{2}$/.test(due || "") ? due : null, done: false, createdAt: Date.now() });
  saveTasks(); renderHud(); logTask({ kind: "task.create", ok: true, detail: title });
}
function renderTasks() {
  const ul = $("taskList");
  if (!state.tasks.length) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "Aucune tâche. Ajoutez-en ou demandez à OMNIA."; ul.replaceChildren(li); return; }
  const sorted = state.tasks.slice().sort((a, b) => a.done - b.done || (a.due || "9").localeCompare(b.due || "9"));
  ul.replaceChildren(...sorted.map((t) => {
    const li = document.createElement("li"); if (t.done) li.className = "done";
    const box = document.createElement("button"); box.className = "box"; box.setAttribute("aria-label", t.done ? "Rouvrir" : "Terminer");
    box.onclick = () => { t.done = !t.done; saveTasks(); renderHud(); logTask({ kind: "task." + (t.done ? "done" : "reopen"), ok: true, detail: t.title }); };
    const s = document.createElement("span"); s.textContent = t.title;
    const d = document.createElement("small"); d.textContent = t.due ? new Date(t.due + "T12:00").toLocaleDateString("fr-FR", { day: "numeric", month: "short" }) : "";
    const del = document.createElement("button"); del.textContent = "×"; del.setAttribute("aria-label", "Supprimer"); del.onclick = () => { state.tasks = state.tasks.filter((x) => x !== t); saveTasks(); renderHud(); };
    li.append(box, s, d, del); return li;
  }));
}

// ── Dialogs, laboratory ──
function openDialog(name) {
  if (name === "connection") { $("apiBase").value = state.prefs.apiBase; $("apiToken").value = state.token || ""; $("allowDeviceVoice").checked = state.prefs.allowDeviceVoice; $("streamPref").checked = state.prefs.stream; $("memoryPref").checked = state.prefs.memoryConsent; $("replayIntro").checked = false; }
  if (name === "models") renderModels();
  $("dlg-" + name).showModal();
}
function renderModels() {
  const ul = $("modelList"); ul.replaceChildren();
  const note = (t) => { const li = document.createElement("li"); li.textContent = t; ul.append(li); };
  if (!state.registry) return note(state.token ? "Registre indisponible." : "Configurez la liaison pour lire le registre.");
  if (!state.registry.models.length) note("Registre vide : aucun modèle déclaré (OMNIA_MODEL_REGISTRY).");
  for (const m of state.registry.models) {
    const li = document.createElement("li");
    const title = document.createElement("div"); title.textContent = `${m.name} — ${m.classification || "?"}`;
    const sub = document.createElement("div"); sub.className = "muted"; sub.textContent = `${m.modelId} · ${m.provider || "?"} · ${m.modalities.join(", ")}${m.toolCalling ? " · outils" : ""}${m.contextWindow ? " · " + m.contextWindow + " tok" : ""} · vérifié ${m.verification.verifiedAt || "non"}`;
    li.append(title, sub);
    if (m.routable) {
      const b = document.createElement("button"); b.type = "button"; b.textContent = state.prefs.model === m.id ? "ACTIF" : "CHOISIR";
      b.onclick = () => { state.prefs.model = state.prefs.model === m.id ? null : m.id; savePrefs(); renderModels(); renderHud(); logTask({ kind: "models.select", ok: true, detail: state.prefs.model || "automatique" }); };
      title.prepend(b);
    } else { const iss = document.createElement("div"); iss.className = "iss"; iss.textContent = "non routable : " + m.issues.join(", "); li.append(iss); }
    ul.append(li);
  }
}
const LAB = [["vision", "Compréhension d'image"], ["image-generation", "Génération d'images"], ["image-editing", "Édition d'images"], ["video-generation", "Génération vidéo"], ["audio-stt", "Transcription (modèle conforme)"], ["audio-tts", "Synthèse vocale (modèle conforme)"], ["3d", "Reconstruction 3D"], ["embeddings", "Mémoire sémantique"]];
function renderLab() {
  const ul = $("labList"); ul.replaceChildren();
  for (const [mod, label] of LAB) {
    const li = document.createElement("li"); const n = document.createElement("span"); n.textContent = label;
    const st = document.createElement("span"); const k = routable(mod).length;
    st.className = "st" + (k ? " ok" : "");
    st.textContent = !state.registry ? "registre non chargé" : k ? `${k} modèle(s) conforme(s)` + (mod === "vision" ? " · actif" : " · interface à venir") : "indisponible — aucun modèle conforme";
    li.append(n, st); ul.append(li);
  }
  const al = $("agentList"); al.replaceChildren();
  for (const a of state.agents || []) {
    const li = document.createElement("li"); const n = document.createElement("span"); n.textContent = a.label;
    const st = document.createElement("span"); st.className = "st" + (a.available ? " ok" : ""); st.textContent = a.available ? `prêt · ${a.models.join(", ")}` : "aucun modèle éligible"; li.append(n, st); al.append(li);
  }
  if (!state.agents) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "Catalogue d'agents non chargé."; al.append(li); }
  renderMediaControls();
  const hasVision = routable("vision").length > 0;
  $("visionRun").disabled = !hasVision || !visionImage || !state.token;
  $("visionState").textContent = !state.token ? "liaison requise" : !hasVision ? "aucun modèle de vision conforme" : "";
}
// Media (compliant models via /media/*)
async function mediaPost(kind, body) { const r = await api("/media/" + kind, { method: "POST", body: JSON.stringify(body), timeout: 120_000 }); logTask({ kind: "media." + kind, ok: r.ok, detail: r.ok ? r.data.model : r.data.error }); return r; }
function renderMediaControls() {
  const av = (k) => !!state.media?.[k]?.available && !!state.token;
  const why = (k) => !state.token ? "liaison requise" : !state.media ? "capacités non chargées" : state.media[k]?.adapter === "not_implemented" ? "adaptateur non implémenté" : "aucun modèle conforme";
  $("imgRun").disabled = !av("image-generation"); $("imgState").textContent = av("image-generation") ? "" : why("image-generation");
  $("sttRec").disabled = !av("audio-stt") || !("MediaRecorder" in window); $("sttState").textContent = av("audio-stt") ? "" : why("audio-stt");
  $("ttsRun").disabled = !av("audio-tts"); $("ttsState").textContent = av("audio-tts") ? "" : why("audio-tts");
}
let recorder = null;
async function toggleStt() {
  if (recorder) { recorder.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = []; recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop()); $("sttRec").textContent = "● Dicter (modèle conforme)"; recorder = null;
      const blob = new Blob(chunks, { type: chunks[0]?.type || "audio/webm" });
      const url = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result.replace(/;codecs=[^;,]+/, "")); fr.readAsDataURL(blob); });
      $("sttState").textContent = "transcription…";
      const r = await mediaPost("audio-stt", { audio: url, language: "fr" });
      $("sttState").textContent = r.ok ? r.data.model : "échec : " + r.data.error; if (r.ok) $("sttOut").textContent = r.data.text;
    };
    recorder.start(); $("sttRec").textContent = "■ Arrêter";
  } catch (e) { $("sttState").textContent = "micro indisponible : " + e.message; recorder = null; }
}
let visionImage = null;
async function runVision() {
  const out = $("visionOut"); out.textContent = ""; $("visionRun").disabled = true; $("visionState").textContent = "analyse…";
  const t0 = performance.now(); let failed = null;
  try {
    await streamChat({ mode: "thinking", memoryConsent: false, messages: [{ role: "user", content: [{ type: "text", text: $("visionPrompt").value.trim() || "Décris cette image." }, { type: "image_url", image_url: { url: visionImage } }] }] },
      { route: (d) => { $("visionState").textContent = d.model.name; }, delta: (d) => { out.textContent += d.text; }, error: (d) => { failed = d.error; } }, { attachments: true });
  } catch { failed = "network"; }
  logTask({ kind: "lab.vision", ok: !failed, detail: failed || "analyse terminée" });
  renderLab();
  $("visionState").textContent = failed ? "échec : " + failed : `${Math.round(performance.now() - t0)} ms`;
}

// ── Environments & panel tabs ──
function switchEnv(name) {
  state.env = name;
  document.querySelectorAll(".env").forEach((e) => (e.hidden = e.dataset.env !== name));
  document.querySelectorAll(".envnav button").forEach((b) => b.classList.toggle("on", b.dataset.env === name));
  if (name === "command") requestAnimationFrame(() => { map?.resize(); map3d?.draw(); });
}
function switchTab(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.dataset.tab !== name));
  if (name === "system") renderSystem();
  if (name === "runs" && state.token) loadRuns();
}

// ── Map (2D lazy-loaded; 3D loaded on demand) ──
let map = null, map3d = null, resolveMap;
const mapLoaded = new Promise((r) => (resolveMap = r));
async function mapReady() {
  const { GeoMap } = await import("./map.js");
  map = new GeoMap($("mapCanvas"), { onChange: updateMapUI, onLog: logTask });
  try {
    const { idbGet } = await import("./store.js");
    const sess = await idbGet("map.session");
    if (sess && map.restoreSession(sess)) logTask({ kind: "map.session", ok: true, detail: `restaurée · ${sess.features.length} géométries · ${sess.edits.length} modification(s)` });
  } catch (e) { logTask({ kind: "map.session", ok: false, detail: e.message }); }
  persistSig = signature() + "|" + map.view.cx.toFixed(0) + map.view.cy.toFixed(0);
  updateMapUI(); refreshSaved(); resolveMap();
}
async function set3D(on) {
  await mapLoaded;
  if (on && !map3d) {
    const { Map3D } = await import("./map3d.js");
    map3d = new Map3D($("map3d"), map, { onPick: (id) => { map.inspected = id || null; if (id) switchTab("building"); updateMapUI(); map3d.draw(); }, onLog: logTask });
    if (map3d.unsupported) { logTask({ kind: "map.3d", ok: false, detail: "WebGL indisponible" }); map3d = null; return false; }
  }
  if (!map3d && on) return false;
  $("map3d").hidden = !on; $("mapCanvas").hidden = on;
  $("tools2d").hidden = on; $("tools3d").hidden = !on;
  $("viewBtn").textContent = on ? "2D" : "3D"; $("viewBtn").setAttribute("aria-pressed", String(on));
  if (on) {
    map.setTool("pan");
    const k = Math.cos((map.centerLonLat()[1] * Math.PI) / 180);
    map3d.cam.dist = Math.max(250, map.view.res * k * map.h * 1.1);
    const stats = map3d.build(); geomSig = signature();
    logTask({ kind: "map.3d", ok: true, detail: `${stats.buildings} bâtiments · ${Math.round(stats.triangles)} triangles` });
    if (!map3d.terrain && map3d.relief) map3d.loadTerrain();
  } else map.resize();
  updateMapUI();
  return true;
}
let geomSig = "", heightVersion = 0;
const signature = () => map ? [map.features.length, map.isolate, map.clipped?.length ?? -1, map.hidden.size, map.selectedIds.size, map.undoStack.length, map.redoStack.length, heightVersion].join("|") : "";
const fmtArea = (a) => a >= 1e6 ? (a / 1e6).toFixed(3) + " km²" : a >= 1e4 ? (a / 1e4).toFixed(2) + " ha" : Math.round(a) + " m²";
const fmtLen = (l) => l >= 1000 ? (l / 1000).toFixed(2) + " km" : Math.round(l) + " m";
const fmtVol = (v) => v >= 1e6 ? (v / 1e6).toFixed(2) + " M m³" : Math.round(v).toLocaleString("fr-FR") + " m³";
function updateMapUI() {
  if (!map) return;
  document.querySelectorAll("[data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === map.tool));
  document.querySelectorAll("[data-op]").forEach((b) => b.classList.toggle("on", b.dataset.op === map.op));
  $("isolateBtn").classList.toggle("on", map.isolate);
  $("undoBtn").disabled = !map.undoStack.length; $("redoBtn").disabled = !map.redoStack.length;
  const hasRegion = map.region.length > 0, hasAny = hasRegion || map.selectedIds.size > 0;
  ["invertBtn", "expSvg", "expPng", "saveSel"].forEach((id) => ($(id).disabled = !hasRegion));
  ["clearSelBtn", "expGeo", "isolateBtn"].forEach((id) => ($(id).disabled = !hasAny));
  const m = map.measures(), b = map.buildingStats();
  $("mArea").textContent = hasRegion ? fmtArea(m.area) : "—"; $("mPerim").textContent = hasRegion ? fmtLen(m.perimeter) : "—";
  $("mCount").textContent = b.count; $("mVol").textContent = b.count ? fmtVol(b.volume) : "—";
  $("mNote").textContent = b.estimatedHeights ? `${b.estimatedHeights} hauteur(s) estimée(s) à 10 m faute de donnée OSM.` : "";
  const hint = map.tool === "polygon" ? (map.draft?.length ? `${map.draft.length} sommets · touchez le premier pour fermer` : "touchez pour poser les sommets") : "";
  $("mapStatus").textContent = [map.statusDetail, hint].filter(Boolean).join(" · ");
  const f = map.inspected ? map.byId(map.inspected) : null;
  $("bEmpty").hidden = !!f; $("bPanel").hidden = !f;
  if (f) {
    const area = map.footprintArea(f), h = map.heightOf(f);
    $("bName").textContent = f.name || "#" + f.id; $("bArea").textContent = fmtArea(area); $("bVol").textContent = fmtVol(area * h);
    $("bH").textContent = h.toFixed(1) + " m"; $("bSrc").textContent = f.heightOverride != null ? "modifiée" : f.heightSource;
    if (document.activeElement !== $("bHeight")) $("bHeight").value = Math.round(h);
    $("bToggle").textContent = map.selectedIds.has(f.id) ? "Désélectionner" : "Sélectionner";
  }
  schedulePersist();
  if (map3d && !$("map3d").hidden) { const sig = signature(); if (sig !== geomSig) { geomSig = sig; map3d.build(); } else map3d.draw(); }
}
// Debounced persistence of the map session to IndexedDB.
let persistSig = "", persistTimer = 0;
function schedulePersist() {
  if (!map) return;
  const sig = signature() + "|" + map.view.cx.toFixed(0) + map.view.cy.toFixed(0) + map.view.res.toFixed(2);
  if (sig === persistSig) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    persistSig = sig;
    try { const { idbSet } = await import("./store.js"); await idbSet("map.session", map.sessionSnapshot()); state.lastPersist = Date.now(); } catch (e) { logTask({ kind: "map.session", ok: false, detail: "sauvegarde : " + e.message }); }
  }, 1200);
}
function download(name, blob) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
function refreshSaved() { const names = Object.keys(map.savedSelections()); $("restoreSel").replaceChildren(new Option("Restaurer…", ""), ...names.map((n) => new Option(n, n))); }

// ── Wiring ──
function autosize() { const t = $("prompt"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 140) + "px"; }
$("composer").addEventListener("submit", (e) => { e.preventDefault(); const v = $("prompt").value.trim(); if (!v && !state.attachments.length) return; $("prompt").value = ""; autosize(); send(v); });
$("prompt").addEventListener("input", autosize);
$("prompt").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover:hover)").matches) { e.preventDefault(); $("composer").requestSubmit(); } });
$("voiceBtn").addEventListener("click", toggleVoice);
$("attachBtn").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", async (e) => { const f = e.target.files[0]; e.target.value = ""; if (!f) return; if (state.attachments.length >= 2) return addBubble({ role: "sys", text: "Deux images maximum par message." }); try { state.attachments.push(await readImage(f)); renderAttachments(); } catch (err) { addBubble({ role: "err", text: "Image illisible : " + err.message }); } });
$("modeSelect").value = state.prefs.mode;
$("modeSelect").addEventListener("change", (e) => { state.prefs.mode = e.target.value; savePrefs(); logTask({ kind: "mode", ok: true, detail: e.target.value }); });
document.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => openDialog(b.dataset.open)));
$("hudTask").addEventListener("click", () => { switchEnv("command"); switchTab("tasks"); });
document.querySelectorAll(".envnav button").forEach((b) => b.addEventListener("click", () => switchEnv(b.dataset.env)));
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
$("saveConn").addEventListener("click", (e) => {
  const v = $("apiBase").value.trim();
  try { const u = new URL(v); if (u.protocol !== "https:" && u.hostname !== "localhost") throw 0; state.prefs.apiBase = v; } catch { e.preventDefault(); $("apiBase").setCustomValidity("HTTPS requis"); $("apiBase").reportValidity(); return; }
  state.token = $("apiToken").value.trim() || null;
  Object.assign(state.prefs, { allowDeviceVoice: $("allowDeviceVoice").checked, stream: $("streamPref").checked, memoryConsent: $("memoryPref").checked });
  if ($("replayIntro").checked) state.prefs.introSeen = false;
  savePrefs(); checkHealth(); renderThread();
});
$("refreshModels").addEventListener("click", (e) => { e.preventDefault(); loadRegistry(); });
addEventListener("online", () => { renderHud(); checkHealth(); });
addEventListener("offline", renderHud);
$("taskForm").addEventListener("submit", (e) => { e.preventDefault(); const v = $("taskInput").value.trim(); if (!v) return; addTask(v, $("taskDue").value); $("taskInput").value = ""; $("taskDue").value = ""; });
$("visionFile").addEventListener("change", async (e) => { const f = e.target.files[0]; if (!f) return; try { visionImage = await readImage(f); $("visionPreview").src = visionImage; $("visionPreview").hidden = false; $("visionHint").hidden = true; } catch (err) { $("visionState").textContent = err.message; } renderLab(); });
$("visionRun").addEventListener("click", runVision);
$("imgRun").addEventListener("click", async () => { const p = $("imgPrompt").value.trim(); if (!p) return; $("imgRun").disabled = true; $("imgState").textContent = "génération…"; const r = await mediaPost("image-generation", { prompt: p, size: $("imgSize").value }); renderMediaControls(); $("imgState").textContent = r.ok ? `${r.data.model} · ${r.data.latencyMs} ms` : "échec : " + r.data.error; if (r.ok) $("imgOut").prepend(...r.data.images.map((src) => { const im = document.createElement("img"); im.src = src; im.alt = p; return im; })); });
$("sttRec").addEventListener("click", toggleStt);
$("ttsRun").addEventListener("click", async () => { const t = $("ttsText").value.trim(); if (!t) return; $("ttsState").textContent = "synthèse…"; const r = await mediaPost("audio-tts", { text: t }); $("ttsState").textContent = r.ok ? r.data.model : "échec : " + r.data.error; if (r.ok) new Audio(r.data.audio).play().catch(() => {}); });
$("agentSelect").value = state.prefs.agent; $("autonomySelect").value = String(state.prefs.autonomy);
$("agentSelect").addEventListener("change", (e) => { state.prefs.agent = e.target.value; savePrefs(); logTask({ kind: "agent.select", ok: true, detail: e.target.value }); });
$("autonomySelect").addEventListener("change", (e) => { state.prefs.autonomy = +e.target.value; savePrefs(); logTask({ kind: "autonomy", ok: true, detail: e.target.value }); });
$("runsRefresh").addEventListener("click", loadRuns);

document.querySelectorAll("[data-tool]").forEach((b) => b.addEventListener("click", () => map?.setTool(b.dataset.tool)));
document.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", () => map?.setOp(b.dataset.op)));
$("undoBtn").onclick = () => map.undo(); $("redoBtn").onclick = () => map.redo();
$("invertBtn").onclick = () => map.invert(); $("clearSelBtn").onclick = () => map.clearSelection();
$("isolateBtn").onclick = () => map.setIsolate(!map.isolate);
$("viewBtn").onclick = () => set3D($("map3d").hidden);
$("northBtn").onclick = () => { map.resetNorth(); if (map3d) { map3d.cam.bearing = 0; map3d.draw(); } };
$("pitchUp").onclick = () => map3d.setPitch(8); $("pitchDown").onclick = () => map3d.setPitch(-8);
$("rotL").onclick = () => map3d.rotate(-15); $("rotR").onclick = () => map3d.rotate(15);
$("reliefBtn").onclick = async () => { map3d.relief = !map3d.relief; $("reliefBtn").classList.toggle("on", map3d.relief); if (map3d.relief && !map3d.terrain) await map3d.loadTerrain(); else map3d.build(); };
$("loadBtn").onclick = () => map.loadVisible();
$("glbBtn").onclick = () => { const bytes = map3d?.exportGLB(); if (!bytes) return logTask({ kind: "export", ok: false, detail: "GLB : aucune géométrie 3D" }); download("omnia-scene.glb", new Blob([bytes], { type: "model/gltf-binary" })); logTask({ kind: "export", ok: true, detail: `GLB · ${map3d.objects.length} objets · ${(bytes.length / 1024).toFixed(0)} Ko` }); };
$("forgetSession").onclick = async () => { try { const { idbDel } = await import("./store.js"); await idbDel("map.session"); persistSig = "forgotten"; logTask({ kind: "map.session", ok: true, detail: "session locale effacée" }); } catch (e) { logTask({ kind: "map.session", ok: false, detail: e.message }); } };
$("placeForm").addEventListener("submit", async (e) => { e.preventDefault(); const q = $("placeInput").value.trim(); if (!q) return; try { const n = await map.search(q); logTask({ kind: "map.search", ok: !!n, detail: n || "introuvable" }); if (n) await map.loadVisible(); if (map3d) { map3d.terrain = null; if (!$("map3d").hidden) { map3d.build(); map3d.loadTerrain(); } } } catch (err) { logTask({ kind: "map.search", ok: false, detail: err.message }); } });
$("expGeo").onclick = () => { download("omnia-selection.geojson", new Blob([map.exportGeoJSON()], { type: "application/geo+json" })); logTask({ kind: "export", ok: true, detail: "GeoJSON" }); };
$("expSvg").onclick = () => { map.setIsolate(true); download("omnia-selection.svg", new Blob([map.exportSVG()], { type: "image/svg+xml" })); logTask({ kind: "export", ok: true, detail: "SVG" }); };
$("expPng").onclick = async () => { const b = await map.exportPNG(); if (b) { download("omnia-selection.png", b); logTask({ kind: "export", ok: true, detail: "PNG transparent" }); } updateMapUI(); };
$("saveSel").onclick = () => { const n = prompt("Nom de la sélection"); if (n && map.saveSelection(n.slice(0, 40))) { refreshSaved(); logTask({ kind: "map.save", ok: true, detail: n }); } };
$("restoreSel").onchange = (e) => { if (e.target.value) map.restoreSelection(e.target.value); e.target.value = ""; };
$("bHeight").addEventListener("input", (e) => { if (!map.inspected) return; map.setHeight(map.inspected, +e.target.value); heightVersion++; updateMapUI(); });
$("bHeight").addEventListener("change", () => logTask({ kind: "map.building", ok: true, detail: "hauteur modifiée" }));
$("bToggle").onclick = () => map.toggleBuilding(map.inspected);
$("bIsolate").onclick = () => { const id = map.inspected; map.region = []; map.selectedIds = new Set([id]); map.setIsolate(true); logTask({ kind: "map.building", ok: true, detail: "bâtiment isolé" }); };
$("bHide").onclick = () => { map.hide(map.inspected); logTask({ kind: "map.building", ok: true, detail: "bâtiment masqué" }); };
$("bShowAll").onclick = () => map.showAll();
$("bExport").onclick = () => { const f = map.byId(map.inspected); download(`omnia-batiment-${f.id}.geojson`, new Blob([map.exportBuilding(f.id)], { type: "application/geo+json" })); };

if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
renderThread(); renderTasks(); renderHud(); renderLab(); boot();
window.__omnia = { state, get map() { return map; }, get map3d() { return map3d; }, executeTool }; // inspection hook for automated validation
