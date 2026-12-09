// OMNIA PWA shell — first launch, functional HUD, real assistant, environments.
// No credential is ever written to storage: the access token lives in memory only.

const $ = (id) => document.getElementById(id);
const DEFAULT_API = "https://aria-brain-staging.quentineros-sevesi.workers.dev";
const PREFS_KEY = "omnia.prefs.v1"; // non-sensitive preferences only
const THREAD_KEY = "omnia.thread.v1"; // conversation text, on this device only

const state = {
  prefs: readJSON(PREFS_KEY, { apiBase: DEFAULT_API, mode: "fast", model: null, introSeen: false, allowDeviceVoice: false }),
  token: null,
  health: null,
  registry: null,
  thread: readJSON(THREAD_KEY, []),
  busy: false,
  log: []
};

function readJSON(key, fallback) { try { return { ...fallback, ...(JSON.parse(localStorage.getItem(key)) ?? {}) }; } catch { return fallback; } }
function readArr(key) { try { const v = JSON.parse(localStorage.getItem(key)); return Array.isArray(v) ? v : []; } catch { return []; } }
state.thread = readArr(THREAD_KEY);
function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs)); } catch {} }
function saveThread() { try { localStorage.setItem(THREAD_KEY, JSON.stringify(state.thread.slice(-60))); } catch {} }

// ── Execution log (real operations only) ──
function logTask(entry) {
  state.log.unshift({ ...entry, at: new Date() });
  state.log.length = Math.min(state.log.length, 80);
  const ol = $("taskLog"); if (!ol) return;
  ol.replaceChildren(...state.log.slice(0, 30).map((e) => {
    const li = document.createElement("li"); if (e.ok === false) li.className = "bad";
    const t = document.createElement("time"); t.textContent = e.at.toLocaleTimeString("fr-FR", { hour12: false });
    li.append(t, `${e.kind} · ${e.detail ?? ""}${e.ms != null ? " · " + e.ms + " ms" : ""}`);
    return li;
  }));
}

// ── Boot sequence: every line reflects an actual check ──
async function boot() {
  const firstLaunch = !state.prefs.introSeen;
  const anim = startBootAnimation($("bootCanvas"));
  const lines = $("bootLog");
  const line = (label) => { const li = document.createElement("li"); li.textContent = label + " "; const s = document.createElement("span"); s.textContent = "…"; li.append(s); lines.append(li); return (v, bad) => { s.textContent = v; if (bad) li.classList.add("bad"); }; };
  const done = () => { anim.stop(); $("boot").classList.add("out"); setTimeout(() => $("boot").hidden = true, 650); $("app").hidden = false; state.prefs.introSeen = true; savePrefs(); mapReady(); };
  $("bootSkip").onclick = done;
  if (!firstLaunch) { setTimeout(done, 350); checkHealth(); return; }
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  await pause(700);
  const sw = line("NOYAU HORS LIGNE");
  sw("serviceWorker" in navigator ? "disponible" : "non supporté", !("serviceWorker" in navigator));
  await pause(260);
  const net = line("RÉSEAU"); net(navigator.onLine ? "en ligne" : "hors ligne", !navigator.onLine);
  await pause(260);
  const brain = line("CERVEAU");
  const h = await checkHealth();
  brain(h ? (h.configured ? "configuré" : "joignable · modèle conforme manquant") : "injoignable", !h || !h.configured);
  await pause(260);
  const st = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  line("MODE")(st ? "application installée" : "navigateur — Partager › Sur l'écran d'accueil");
  await pause(500);
  $("bootEnter").hidden = false; $("bootEnter").onclick = done; $("bootEnter").focus();
}

function startBootAnimation(canvas) {
  const g = canvas.getContext("2d"); let raf = 0, t0 = performance.now();
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  // Icosahedron wireframe — a geometric "intelligence" core.
  const p = (1 + Math.sqrt(5)) / 2;
  const V = [[-1, p, 0], [1, p, 0], [-1, -p, 0], [1, -p, 0], [0, -1, p], [0, 1, p], [0, -1, -p], [0, 1, -p], [p, 0, -1], [p, 0, 1], [-p, 0, -1], [-p, 0, 1]];
  const E = []; for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) { const d = Math.hypot(...V[i].map((v, k) => v - V[j][k])); if (Math.abs(d - 2) < 1e-6) E.push([i, j]); }
  const frame = (now) => {
    const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(devicePixelRatio || 1, 2);
    if (canvas.width !== w * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const t = reduce ? 0.6 : (now - t0) / 1000, grow = Math.min(1, t / 1.4);
    const cx = w / 2, cy = h * 0.4, R = Math.min(w, h) * 0.13 * (0.6 + 0.4 * grow);
    // orbits
    g.strokeStyle = "rgba(255,255,255,0.08)"; g.lineWidth = 1;
    for (let k = 1; k <= 3; k++) { g.beginPath(); g.ellipse(cx, cy, R * (1.4 + k * 0.45), R * (0.35 + k * 0.12), t * 0.1 * k, 0, Math.PI * 2 * grow); g.stroke(); }
    const a = t * 0.45, b = t * 0.3, ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    const P = V.map(([x, y, z]) => { const x1 = x * ca - z * sa, z1 = x * sa + z * ca; const y1 = y * cb - z1 * sb, z2 = y * sb + z1 * cb; const s = 3.2 / (3.2 + z2 * 0.35); return [cx + x1 * R * 0.55 * s, cy + y1 * R * 0.55 * s, z2]; });
    E.forEach(([i, j], n) => { if (n / E.length > grow) return; const depth = (P[i][2] + P[j][2]) / 2; g.strokeStyle = `rgba(255,255,255,${0.25 + 0.35 * (1 - (depth + 1.9) / 3.8)})`; g.beginPath(); g.moveTo(P[i][0], P[i][1]); g.lineTo(P[j][0], P[j][1]); g.stroke(); });
    g.fillStyle = "#fff"; P.forEach(([x, y, z]) => { if (z < 0) g.fillRect(x - 1, y - 1, 2, 2); });
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return { stop: () => cancelAnimationFrame(raf) };
}

// ── Brain API ──
async function api(path, init = {}) {
  const headers = { ...(init.headers || {}) };
  if (state.token) headers.Authorization = "Bearer " + state.token;
  if (init.body) headers["Content-Type"] = "application/json";
  const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), init.timeout || 60_000);
  try {
    const res = await fetch(state.prefs.apiBase.replace(/\/+$/, "") + path, { ...init, headers, signal: ctrl.signal, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } finally { clearTimeout(timer); }
}

async function checkHealth() {
  setHud("hudLinkV", "…", "wait");
  const t0 = performance.now();
  try {
    const r = await api("/health", { timeout: 8000 });
    state.health = r.ok ? r.data : null;
    logTask({ kind: "brain.health", ok: r.ok, detail: r.ok ? (r.data.configured ? "configuré" : "non configuré") : "HTTP " + r.status, ms: Math.round(performance.now() - t0) });
  } catch (e) {
    state.health = null;
    logTask({ kind: "brain.health", ok: false, detail: navigator.onLine ? "injoignable" : "hors ligne" });
  }
  renderHud();
  if (state.token) await loadRegistry();
  return state.health;
}

async function loadRegistry() {
  try {
    const r = await api("/models", { timeout: 8000 });
    state.registry = r.ok ? r.data : null;
    logTask({ kind: "models.registry", ok: r.ok, detail: r.ok ? `${r.data.models.filter((m) => m.routable).length}/${r.data.models.length} routables` : "HTTP " + r.status + (r.data.error ? " " + r.data.error : "") });
  } catch { state.registry = null; }
  renderHud(); renderModels(); renderLab();
}

function setHud(id, text, cls) { const el = $(id); el.textContent = text; el.className = "v" + (cls ? " " + cls : ""); }
function renderHud() {
  const h = state.health;
  if (!navigator.onLine) setHud("hudLinkV", "hors ligne", "bad");
  else if (!h) setHud("hudLinkV", "injoignable", "bad");
  else if (!state.token) setHud("hudLinkV", "jeton requis", "wait");
  else setHud("hudLinkV", h.configured ? "opérationnel" : "partiel", h.configured ? "ok" : "bad");
  const routable = state.registry?.models.filter((m) => m.routable) || [];
  const chosen = routable.find((m) => m.id === state.prefs.model) || routable[0];
  if (chosen) setHud("hudModelV", chosen.name, "ok");
  else if (h && h.model) setHud("hudModelV", h.model, "ok");
  else setHud("hudModelV", h ? "aucun conforme" : "—", h ? "bad" : "");
  setHud("hudTaskV", state.busy ? "réponse en cours" : "inactif", state.busy ? "wait" : "");
  $("voiceBtn").disabled = !voiceAvailable();
}

// ── Assistant ──
function renderThread() {
  const el = $("thread"); el.replaceChildren();
  if (!state.thread.length) {
    addBubble({ role: "sys", text: "OMNIA est prêt.\nÉcrivez une demande ci-dessous. Si la liaison n'est pas configurée, touchez LIAISON en haut." }, false);
  }
  state.thread.forEach((m) => addBubble(m, false));
  el.scrollTop = el.scrollHeight;
}
function addBubble(m, scroll = true) {
  const a = document.createElement("article"); a.className = "msg " + m.role;
  const who = document.createElement("div"); who.className = "who"; who.textContent = { user: "VOUS", assistant: "OMNIA", sys: "SYSTÈME", err: "ERREUR" }[m.role];
  const body = document.createElement("div"); body.className = "body"; body.textContent = m.text;
  a.append(who, body);
  if (m.meta) { const meta = document.createElement("div"); meta.className = "meta"; meta.textContent = m.meta; a.append(meta); }
  if (m.role === "assistant") {
    const tools = document.createElement("div"); tools.className = "tools";
    const copy = document.createElement("button"); copy.textContent = "COPIER"; copy.onclick = () => navigator.clipboard?.writeText(m.text).then(() => copy.textContent = "COPIÉ");
    const regen = document.createElement("button"); regen.textContent = "RÉGÉNÉRER"; regen.onclick = regenerate;
    tools.append(copy, regen);
    if (voiceAvailable() && "speechSynthesis" in window) { const say = document.createElement("button"); say.textContent = "LIRE"; say.onclick = () => speak(m.text); tools.append(say); }
    a.append(tools);
  }
  $("thread").append(a);
  if (scroll) $("thread").scrollTop = $("thread").scrollHeight;
  return a;
}

async function send(text) {
  if (state.busy) return;
  if (!state.token) { openDialog("connection"); addBubble({ role: "sys", text: "Jeton d'accès requis pour joindre le cerveau. Il reste en mémoire uniquement." }); return; }
  if (handleLocalCommand(text)) return;
  state.thread.push({ role: "user", text }); saveThread(); addBubble({ role: "user", text });
  await ask();
}
async function ask() {
  state.busy = true; renderHud();
  const pending = addBubble({ role: "assistant", text: "" }); pending.querySelector(".body").innerHTML = '<span class="typing"></span>'; pending.querySelector(".tools")?.remove();
  const messages = state.thread.filter((m) => m.role === "user" || m.role === "assistant").slice(-20).map((m) => ({ role: m.role, content: m.text.slice(0, 4000) }));
  const t0 = performance.now();
  try {
    const r = await api("/chat", { method: "POST", body: JSON.stringify({ messages, mode: state.prefs.mode, model: state.prefs.model || undefined, memoryConsent: false }) });
    pending.remove();
    const ms = Math.round(performance.now() - t0);
    if (!r.ok) {
      const reason = { no_compliant_model: "Aucun modèle conforme vérifié n'est configuré sur le cerveau. Rien n'a été envoyé à un autre modèle.", compliant_models_unavailable: "Les modèles conformes déclarés ne répondent pas. Aucun repli vers un modèle standard.", unauthorized: "Jeton refusé.", invalid_provider_output: "Le modèle a renvoyé une action non autorisée ; elle a été bloquée." }[r.data.error] || `Échec (${r.status} ${r.data.error || ""})`;
      addBubble({ role: "err", text: reason });
      logTask({ kind: "chat", ok: false, detail: r.data.error || "HTTP " + r.status, ms });
    } else {
      const m = { role: "assistant", text: r.data.reply, meta: `${r.data.modelInfo?.name || r.data.model} · ${r.data.mode?.toUpperCase() || ""} · ${ms} ms` };
      state.thread.push(m); saveThread(); addBubble(m);
      logTask({ kind: "chat", ok: true, detail: r.data.model, ms });
      if (r.data.action === "open_visualization" && r.data.scene === "map") switchEnv("command");
    }
  } catch (e) {
    pending.remove();
    addBubble({ role: "err", text: navigator.onLine ? "Cerveau injoignable (délai dépassé ou réseau)." : "Hors ligne. Le message reste dans l'historique ; réessayez avec RÉGÉNÉRER quand le réseau revient." });
    logTask({ kind: "chat", ok: false, detail: "réseau" });
  } finally { state.busy = false; renderHud(); }
}
function regenerate() {
  while (state.thread.length && state.thread.at(-1).role === "assistant") state.thread.pop();
  saveThread(); renderThread(); ask();
}

// Local, deterministic map commands (executed by the app, not simulated by a model).
function handleLocalCommand(text) {
  const t = text.toLowerCase();
  const reply = (s) => { state.thread.push({ role: "user", text }, { role: "assistant", text: s, meta: "commande locale · carte" }); saveThread(); renderThread(); };
  if (!map) return false;
  if (/(calcule|quelle est).*(aire|surface)/.test(t)) { const m = map.measures(); reply(map.region.length ? `Aire sélectionnée : ${fmtArea(m.area)} · périmètre ${fmtLen(m.perimeter)} · ${m.parts} partie(s).` : "Aucune sélection active sur la carte."); return true; }
  if (/inverse(r)? la s[ée]lection/.test(t)) { reply(map.invert() ? "Sélection inversée (cadre visible)." : "Aucune sélection à inverser."); return true; }
  if (/(isole|supprime tout .*hors|retire tout .*hors)/.test(t)) { if (!map.region.length) { reply("Aucune sélection : dessinez d'abord une zone."); return true; } map.setIsolate(true); updateMapUI(); switchEnv("command"); reply("Géométrie isolée dans la sélection."); return true; }
  if (/(ouvre|montre|affiche).*(carte|map)/.test(t)) { switchEnv("command"); reply("Centre de commande ouvert."); return true; }
  const go = t.match(/^(?:va|aller|centre(?:-toi)?|zoom(?:e)?) (?:à|a|sur) (.+)$/); if (go) { switchEnv("command"); map.search(go[1]).then((n) => reply(n ? "Carte centrée sur " + n + "." : "Lieu introuvable.")).catch(() => reply("Recherche de lieu indisponible.")); return true; }
  return false;
}

// ── Voice (device engine; outside the compliant registry, opt-in only) ──
function voiceAvailable() { return state.prefs.allowDeviceVoice && ("webkitSpeechRecognition" in window || "SpeechRecognition" in window); }
let recognizer = null;
function toggleVoice() {
  if (!voiceAvailable()) { openDialog("connection"); return; }
  if (recognizer) { recognizer.stop(); return; }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  recognizer = new SR(); recognizer.lang = "fr-FR"; recognizer.interimResults = true;
  $("voiceBtn").classList.add("live");
  recognizer.onresult = (e) => { $("prompt").value = [...e.results].map((r) => r[0].transcript).join(""); autosize(); };
  recognizer.onend = () => { $("voiceBtn").classList.remove("live"); recognizer = null; const v = $("prompt").value.trim(); if (v) { $("prompt").value = ""; autosize(); send(v); } };
  recognizer.onerror = (e) => logTask({ kind: "voice", ok: false, detail: e.error });
  recognizer.start();
}
function speak(text) { const u = new SpeechSynthesisUtterance(text); u.lang = "fr-FR"; speechSynthesis.cancel(); speechSynthesis.speak(u); }

// ── Dialogs ──
function openDialog(name) {
  if (name === "connection") { $("apiBase").value = state.prefs.apiBase; $("apiToken").value = state.token || ""; $("allowDeviceVoice").checked = state.prefs.allowDeviceVoice; $("replayIntro").checked = false; }
  if (name === "models") renderModels();
  $("dlg-" + name).showModal();
}
function renderModels() {
  const ul = $("modelList"); ul.replaceChildren();
  if (!state.registry) { const li = document.createElement("li"); li.textContent = state.token ? "Registre indisponible." : "Configurez la liaison pour lire le registre."; ul.append(li); return; }
  if (!state.registry.models.length) { const li = document.createElement("li"); li.textContent = "Registre vide : aucun modèle déclaré (OMNIA_MODEL_REGISTRY)."; ul.append(li); }
  for (const m of state.registry.models) {
    const li = document.createElement("li");
    const title = document.createElement("div"); title.textContent = `${m.name} — ${m.classification || "?"}`;
    const sub = document.createElement("div"); sub.className = "muted"; sub.textContent = `${m.modelId} · ${m.provider || "?"} · ${m.modalities.join(", ")} · vérifié ${m.verification.verifiedAt || "non"}`;
    li.append(title, sub);
    if (m.routable) {
      const b = document.createElement("button"); b.type = "button"; b.textContent = state.prefs.model === m.id ? "ACTIF" : "CHOISIR";
      b.onclick = () => { state.prefs.model = m.id; savePrefs(); renderModels(); renderHud(); logTask({ kind: "models.select", ok: true, detail: m.id }); };
      title.prepend(b);
    } else { const iss = document.createElement("div"); iss.className = "iss"; iss.textContent = "non routable : " + m.issues.join(", "); li.append(iss); }
    ul.append(li);
  }
}
const LAB = [
  ["vision", "Compréhension d'image"], ["image-generation", "Génération d'images"], ["image-editing", "Édition d'images"],
  ["video-generation", "Génération vidéo"], ["audio-stt", "Transcription vocale"], ["audio-tts", "Synthèse vocale"],
  ["3d", "Reconstruction 3D"], ["embeddings", "Mémoire sémantique (embeddings)"]
];
function renderLab() {
  const ul = $("labList"); ul.replaceChildren();
  const models = state.registry?.models || [];
  for (const [mod, label] of LAB) {
    const li = document.createElement("li"); const n = document.createElement("span"); n.textContent = label;
    const st = document.createElement("span"); st.className = "st";
    const declared = models.filter((m) => m.routable && m.modalities.includes(mod));
    st.textContent = !state.registry ? "registre non chargé" : declared.length ? `${declared.length} modèle(s) conforme(s) · interface à venir` : "indisponible — aucun modèle conforme";
    li.append(n, st); ul.append(li);
  }
}

// ── Environments ──
function switchEnv(name) {
  document.querySelectorAll(".env").forEach((e) => e.hidden = e.dataset.env !== name);
  document.querySelectorAll(".envnav button").forEach((b) => b.classList.toggle("on", b.dataset.env === name));
  if (name === "command") requestAnimationFrame(() => map?.resize());
}

// ── Map (lazy-loaded so it never blocks the shell) ──
let map = null;
async function mapReady() {
  const { GeoMap } = await import("./map.js");
  map = new GeoMap($("mapCanvas"), { onChange: updateMapUI, onLog: logTask });
  updateMapUI(); refreshSaved();
}
const fmtArea = (a) => a >= 1e6 ? (a / 1e6).toFixed(3) + " km²" : a >= 1e4 ? (a / 1e4).toFixed(2) + " ha" : Math.round(a) + " m²";
const fmtLen = (l) => l >= 1000 ? (l / 1000).toFixed(2) + " km" : Math.round(l) + " m";
function updateMapUI() {
  if (!map) return;
  document.querySelectorAll("[data-tool]").forEach((b) => { b.classList.toggle("on", b.dataset.tool === map.tool); b.disabled = map.view.tilt && b.dataset.tool !== "pan"; });
  document.querySelectorAll("[data-op]").forEach((b) => b.classList.toggle("on", b.dataset.op === map.op));
  $("isolateBtn").classList.toggle("on", map.isolate);
  $("tiltBtn").classList.toggle("on", map.view.tilt);
  $("undoBtn").disabled = !map.undoStack.length; $("redoBtn").disabled = !map.redoStack.length;
  const has = map.region.length > 0;
  ["invertBtn", "clearSelBtn", "expGeo", "expSvg", "expPng", "saveSel"].forEach((id) => $(id).disabled = !has);
  const m = map.measures();
  $("mArea").textContent = has ? fmtArea(m.area) : "—"; $("mPerim").textContent = has ? fmtLen(m.perimeter) : "—"; $("mParts").textContent = m.parts;
  const hint = map.tool === "polygon" ? (map.draft?.length ? `${map.draft.length} sommets · touchez le premier pour fermer` : "touchez pour poser les sommets") : "";
  $("mapStatus").textContent = [map.statusDetail, hint].filter(Boolean).join(" · ");
}
function download(name, blob) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
function refreshSaved() {
  const sel = $("restoreSel"); const names = Object.keys(map.savedSelections());
  sel.replaceChildren(new Option("Restaurer…", ""), ...names.map((n) => new Option(n, n)));
}

// ── Wiring ──
function autosize() { const t = $("prompt"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 140) + "px"; }
$("composer").addEventListener("submit", (e) => { e.preventDefault(); const v = $("prompt").value.trim(); if (!v) return; $("prompt").value = ""; autosize(); send(v); });
$("prompt").addEventListener("input", autosize);
$("prompt").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover:hover)").matches) { e.preventDefault(); $("composer").requestSubmit(); } });
$("voiceBtn").addEventListener("click", toggleVoice);
$("modeSelect").value = state.prefs.mode;
$("modeSelect").addEventListener("change", (e) => { state.prefs.mode = e.target.value; savePrefs(); logTask({ kind: "mode", ok: true, detail: e.target.value }); });
document.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", () => openDialog(b.dataset.open)));
document.querySelectorAll(".envnav button").forEach((b) => b.addEventListener("click", () => switchEnv(b.dataset.env)));
$("saveConn").addEventListener("click", (e) => {
  const base = $("apiBase").value.trim();
  try { const u = new URL(base); if (u.protocol !== "https:" && u.hostname !== "localhost") throw 0; state.prefs.apiBase = base; } catch { e.preventDefault(); $("apiBase").setCustomValidity("HTTPS requis"); $("apiBase").reportValidity(); return; }
  state.token = $("apiToken").value.trim() || null;
  state.prefs.allowDeviceVoice = $("allowDeviceVoice").checked;
  if ($("replayIntro").checked) state.prefs.introSeen = false;
  savePrefs(); checkHealth(); renderThread();
});
$("refreshModels").addEventListener("click", (e) => { e.preventDefault(); loadRegistry(); });
addEventListener("online", () => { renderHud(); checkHealth(); });
addEventListener("offline", renderHud);

document.querySelectorAll("[data-tool]").forEach((b) => b.addEventListener("click", () => map?.setTool(b.dataset.tool)));
document.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", () => map?.setOp(b.dataset.op)));
$("undoBtn").onclick = () => map.undo(); $("redoBtn").onclick = () => map.redo();
$("invertBtn").onclick = () => map.invert(); $("clearSelBtn").onclick = () => map.clearSelection();
$("isolateBtn").onclick = () => map.setIsolate(!map.isolate);
$("tiltBtn").onclick = () => { map.view.tilt = !map.view.tilt; $("mapWrap").classList.toggle("tilt", map.view.tilt); if (map.view.tilt) map.setTool("pan"); updateMapUI(); };
$("northBtn").onclick = () => map.resetNorth();
$("loadBtn").onclick = () => map.loadVisible();
$("placeForm").addEventListener("submit", async (e) => { e.preventDefault(); const q = $("placeInput").value.trim(); if (!q) return; try { const n = await map.search(q); logTask({ kind: "map.search", ok: !!n, detail: n || "introuvable" }); if (n) map.loadVisible(); } catch (err) { logTask({ kind: "map.search", ok: false, detail: err.message }); } });
$("expGeo").onclick = () => { download("omnia-selection.geojson", new Blob([map.exportGeoJSON()], { type: "application/geo+json" })); logTask({ kind: "export", ok: true, detail: "GeoJSON" }); };
$("expSvg").onclick = () => { map.setIsolate(true); download("omnia-selection.svg", new Blob([map.exportSVG()], { type: "image/svg+xml" })); logTask({ kind: "export", ok: true, detail: "SVG" }); };
$("expPng").onclick = async () => { const b = await map.exportPNG(); if (b) { download("omnia-selection.png", b); logTask({ kind: "export", ok: true, detail: "PNG transparent" }); } updateMapUI(); };
$("saveSel").onclick = () => { const n = prompt("Nom de la sélection"); if (n && map.saveSelection(n.slice(0, 40))) { refreshSaved(); logTask({ kind: "map.save", ok: true, detail: n }); } };
$("restoreSel").onchange = (e) => { if (e.target.value) map.restoreSelection(e.target.value); e.target.value = ""; };

if ("serviceWorker" in navigator && location.protocol !== "file:") navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
renderThread(); renderHud(); renderLab(); boot();
window.__omnia = { state, get map() { return map; } }; // inspection hook for automated validation
