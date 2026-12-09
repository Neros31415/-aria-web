// OMNIA geometric map engine — canvas vector renderer with real selection algebra.
import * as G from "./geo.js";

const OVERPASS = "https://overpass-api.de/api/interpreter";
const NOMINATIM = "https://nominatim.openstreetmap.org/search";
const MAX_FETCH_SPAN_M = 2600;

export class GeoMap {
  constructor(canvas, { onChange = () => {}, onLog = () => {} } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onChange = onChange;
    this.log = onLog;
    const [cx, cy] = G.project([2.3376, 48.8606]); // Paris, Louvre — default view
    this.view = { cx, cy, res: 1.6, rot: 0, tilt: false };
    this.features = []; // {kind:"building"|"water"|"park"|"road"|"rail", type:"polygon"|"line", coords:[[x,y]...] (mercator), bbox}
    this.loadedKeys = new Set();
    this.region = []; // selection region in mercator
    this.undoStack = []; this.redoStack = [];
    this.tool = "pan"; this.op = "add";
    this.isolate = false;
    this.selectedIds = new Set(); // individually selected elements (buildings)
    this.hidden = new Set();      // elements hidden by the user
    this.inspected = null;        // element shown in the inspector
    this.clipped = null;
    this.draft = null; // in-progress ring (mercator)
    this.pointers = new Map();
    this.status = "idle"; this.statusDetail = "";
    this._resize = () => this.resize();
    addEventListener("resize", this._resize);
    this.bindInput();
    this.resize();
  }

  // ── geometry helpers ──
  toScreen([x, y]) {
    const { cx, cy, res, rot } = this.view;
    const dx = (x - cx) / res, dy = -(y - cy) / res;
    const c = Math.cos(rot), s = Math.sin(rot);
    return [this.w / 2 + dx * c - dy * s, this.h / 2 + dx * s + dy * c];
  }
  toWorld([sx, sy]) {
    const { cx, cy, res, rot } = this.view;
    const ux = sx - this.w / 2, uy = sy - this.h / 2;
    const c = Math.cos(rot), s = Math.sin(rot);
    const dx = ux * c + uy * s, dy = -ux * s + uy * c;
    return [cx + dx * res, cy - dy * res];
  }
  viewRing() {
    return [[0, 0], [this.w, 0], [this.w, this.h], [0, this.h]].map((p) => this.toWorld(p));
  }
  viewBBoxLonLat() {
    const ll = this.viewRing().map(G.unproject);
    const lons = ll.map((p) => p[0]), lats = ll.map((p) => p[1]);
    return [Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons)];
  }
  spanMeters() {
    const [s, w, n, e] = this.viewBBoxLonLat();
    return Math.max(G.haversine([w, s], [e, s]), G.haversine([w, s], [w, n]));
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(devicePixelRatio || 1, 2.5);
    this.w = r.width; this.h = r.height; this.dpr = dpr;
    this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
    this.draw();
  }

  // ── data ──
  async loadVisible() {
    const span = this.spanMeters();
    if (span > MAX_FETCH_SPAN_M) {
      this.setStatus("zoom", "Zoomez (< 2,6 km) pour charger la géométrie OpenStreetMap");
      return { ok: false, reason: "too_wide" };
    }
    const [s, w, n, e] = this.viewBBoxLonLat().map((v) => +v.toFixed(5));
    const key = [s, w, n, e].join(",");
    if (this.loadedKeys.has(key)) return { ok: true, cached: true };
    const bb = `(${s},${w},${n},${e})`;
    const q = `[out:json][timeout:25];(way["building"]${bb};way["highway"]${bb};way["natural"="water"]${bb};way["waterway"]${bb};way["leisure"="park"]${bb};way["railway"="rail"]${bb};);out geom;`;
    this.setStatus("loading", "Chargement OpenStreetMap…");
    const t0 = performance.now();
    try {
      const res = await fetch(OVERPASS, { method: "POST", body: "data=" + encodeURIComponent(q), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      const added = this.ingest(data.elements || []);
      this.loadedKeys.add(key);
      this.setStatus("ready", `${this.features.length} géométries`);
      this.log({ kind: "map.load", ok: true, detail: `+${added} géométries OSM`, ms: Math.round(performance.now() - t0) });
      this.recomputeClip(); this.draw();
      return { ok: true, added };
    } catch (err) {
      this.setStatus("error", navigator.onLine ? "Source OSM indisponible (" + err.message + ")" : "Hors ligne : géométrie non chargée");
      this.log({ kind: "map.load", ok: false, detail: String(err.message || err) });
      return { ok: false, reason: "fetch_failed" };
    }
  }

  ingest(elements) {
    const seen = new Set(this.features.map((f) => f.id));
    let added = 0;
    for (const el of elements) {
      if (el.type !== "way" || !el.geometry || seen.has(el.id)) continue;
      const t = el.tags || {};
      const kind = t.building ? "building" : t.natural === "water" ? "water" : t.leisure === "park" ? "park" : t.railway ? "rail" : t.waterway ? "waterway" : "road";
      const coords = el.geometry.map((g) => G.project([g.lon, g.lat]));
      const closed = el.nodes && el.nodes[0] === el.nodes[el.nodes.length - 1];
      const type = closed && (kind === "building" || kind === "water" || kind === "park") ? "polygon" : "line";
      const ring = type === "polygon" ? G.normalizeRing(coords) : coords;
      if (ring.length < (type === "polygon" ? 3 : 2)) continue;
      const xs = ring.map((p) => p[0]), ys = ring.map((p) => p[1]);
      const h = parseFloat(t.height), lv = parseFloat(t["building:levels"]);
      const height = kind !== "building" ? 0 : Number.isFinite(h) ? h : Number.isFinite(lv) ? lv * 3.2 : 10;
      const heightSource = kind !== "building" ? null : Number.isFinite(h) ? "osm:height" : Number.isFinite(lv) ? "osm:levels" : "estimée";
      this.features.push({ id: el.id, kind, type, coords: ring, bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], name: t.name || null, highway: t.highway || null, height, heightSource });
      added++;
    }
    return added;
  }

  async search(query) {
    const url = NOMINATIM + "?format=jsonv2&limit=1&q=" + encodeURIComponent(query);
    const res = await fetch(url, { headers: { "Accept-Language": "fr" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const [hit] = await res.json();
    if (!hit) return null;
    [this.view.cx, this.view.cy] = G.project([+hit.lon, +hit.lat]);
    this.view.res = 1.6;
    this.draw(); this.onChange();
    return hit.display_name;
  }

  setStatus(status, detail) { this.status = status; this.statusDetail = detail; this.onChange(); }

  // ── selection algebra ──
  snapshot() { return JSON.stringify(this.region); }
  commit(newRegion, label) {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
    this.region = newRegion;
    this.recomputeClip();
    this.log({ kind: "map.select", ok: true, detail: label });
    this.draw(); this.onChange();
  }
  applyRing(ring, label) {
    ring = G.normalizeRing(ring);
    if (ring.length < 3 || Math.abs(G.ringArea(ring)) < 1e-6) return false;
    let next;
    try {
      if (this.op === "add") next = this.region.length ? G.regionUnion(this.region, ring) : [[ring]];
      else if (this.op === "subtract") next = G.regionSubtract(this.region, ring);
      else next = G.regionIntersect(this.region, ring);
    } catch (err) {
      this.log({ kind: "map.select", ok: false, detail: "Géométrie dégénérée : " + err.message });
      return false;
    }
    this.commit(next, `${label} · ${{ add: "ajout", subtract: "soustraction", intersect: "intersection" }[this.op]}`);
    return true;
  }
  invert() {
    if (!this.region.length) return false;
    this.commit(G.regionInvert(this.region, this.viewRing()), "inversion (cadre visible)");
    return true;
  }
  clearSelection() { this.selectedIds.clear(); this.inspected = null; this.isolate = false; if (this.region.length) this.commit([], "sélection effacée"); else { this.recomputeClip(); this.draw(); this.onChange(); } }
  undo() { if (!this.undoStack.length) return; this.redoStack.push(this.snapshot()); this.region = JSON.parse(this.undoStack.pop()); this.recomputeClip(); this.draw(); this.onChange(); }
  redo() { if (!this.redoStack.length) return; this.undoStack.push(this.snapshot()); this.region = JSON.parse(this.redoStack.pop()); this.recomputeClip(); this.draw(); this.onChange(); }
  setIsolate(on) { if (on && !this.region.length && !this.selectedIds.size) return false; this.isolate = on; this.recomputeClip(); this.draw(); this.onChange(); }

  regionLonLat() { return this.region.map((poly) => poly.map((ring) => ring.map(G.unproject))); }
  measures() {
    const ll = this.regionLonLat();
    return { area: G.geodesicRegionArea(ll), perimeter: G.geodesicRegionPerimeter(ll), parts: this.region.length };
  }

  centerLonLat() { return G.unproject([this.view.cx, this.view.cy]); }
  footprintArea(f) { return G.geodesicRingArea(f.coords.map(G.unproject)); }
  buildingFeature(f) {
    return { ...G.regionToGeoJSON([[f.coords.map(G.unproject)]], { kind: f.kind, name: f.name, osm_way: f.id, height_m: +this.heightOf(f).toFixed(2), height_source: f.heightOverride != null ? "modifiée" : f.heightSource, footprint_m2: Math.round(this.footprintArea(f)) }) };
  }
  exportBuilding(id) { const f = this.byId(id); return JSON.stringify({ type: "FeatureCollection", features: [this.buildingFeature(f)], properties: { source: "© OpenStreetMap contributors", generator: "OMNIA" } }, null, 1); }
  heightOf(f) { return f.heightOverride ?? f.height ?? 0; }
  byId(id) { return this.features.find((f) => f.id === id) || null; }
  centroid(ring) { let x = 0, y = 0; for (const p of ring) { x += p[0]; y += p[1]; } return [x / ring.length, y / ring.length]; }
  /** Select buildings by height, inside the view or inside the current selection. */
  selectBuildings({ min_height = -Infinity, max_height = Infinity, within_selection = false } = {}) {
    const vr = this.viewRing();
    const scope = within_selection && this.region.length ? (p) => G.pointInRegion(p, this.region) : (p) => G.pointInRing(p, vr);
    const ids = this.features.filter((f) => f.kind === "building" && f.type === "polygon" && !this.hidden.has(f.id)
      && this.heightOf(f) >= min_height && this.heightOf(f) <= max_height && scope(this.centroid(f.coords))).map((f) => f.id);
    this.selectedIds = new Set(ids);
    this.recomputeClip();
    this.log({ kind: "map.buildings", ok: true, detail: `${ids.length} bâtiment(s) sélectionné(s)` });
    this.draw(); this.onChange();
    return ids.length;
  }
  toggleBuilding(id) {
    this.selectedIds.has(id) ? this.selectedIds.delete(id) : this.selectedIds.add(id);
    this.recomputeClip(); this.draw(); this.onChange();
  }
  setHeight(id, h) { const f = this.byId(id); if (!f) return; f.heightOverride = Math.max(0, Math.min(1000, h)); this.onChange(); this.draw(); }
  hide(id) { this.hidden.add(id); this.selectedIds.delete(id); if (this.inspected === id) this.inspected = null; this.recomputeClip(); this.draw(); this.onChange(); }
  showAll() { this.hidden.clear(); this.recomputeClip(); this.draw(); this.onChange(); }
  /** Statistics for buildings in the selection (region and/or individually selected). */
  buildingStats() {
    const inScope = (f) => this.selectedIds.has(f.id) || (this.region.length && G.pointInRegion(this.centroid(f.coords), this.region));
    const list = this.features.filter((f) => f.kind === "building" && f.type === "polygon" && !this.hidden.has(f.id) && inScope(f));
    let area = 0, volume = 0, hsum = 0, hmax = 0, estimated = 0;
    for (const f of list) {
      const a = G.geodesicRingArea(f.coords.map(G.unproject)); const h = this.heightOf(f);
      area += a; volume += a * h; hsum += h; hmax = Math.max(hmax, h); if (f.heightSource === "estimée" && f.heightOverride == null) estimated++;
    }
    return { count: list.length, footprint: area, volume, avgHeight: list.length ? hsum / list.length : 0, maxHeight: hmax, estimatedHeights: estimated };
  }

  recomputeClip() {
    if (this.isolate && !this.region.length && this.selectedIds.size) {
      this.clipped = this.features.filter((f) => this.selectedIds.has(f.id)); return;
    }
    if (!this.isolate || !this.region.length) { this.clipped = null; return; }
    const rb = this.regionBBox();
    const out = [];
    for (const f of this.features) {
      if (this.hidden.has(f.id)) continue;
      if (f.bbox[2] < rb[0] || f.bbox[0] > rb[2] || f.bbox[3] < rb[1] || f.bbox[1] > rb[3]) continue;
      try {
        if (f.type === "polygon") {
          for (const poly of G.clipPolygonToRegion([f.coords], this.region)) out.push({ ...f, type: "polygon", poly });
        } else {
          for (const line of G.clipLineToRegion(f.coords, this.region)) out.push({ ...f, type: "line", coords: line });
        }
      } catch { /* skip degenerate feature, counted below */ }
    }
    this.clipped = out;
  }
  regionBBox() {
    const pts = this.region.flatMap((p) => p[0]);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  selectFeatureAt(screenPt) {
    const w = this.toWorld(screenPt);
    const hit = [...this.features].reverse().find((f) => f.type === "polygon" && G.pointInRing(w, f.coords));
    if (!hit) return false;
    return this.applyRing(hit.coords, "élément " + (hit.name || hit.kind));
  }

  // ── export ──
  exportGeoJSON() {
    const features = this.region.length ? [G.regionToGeoJSON(this.regionLonLat(), { role: "selection", ...this.measures(), buildings: this.buildingStats() })] : [];
    if (!this.region.length) for (const id of this.selectedIds) { const f = this.byId(id); if (f) features.push(this.buildingFeature(f)); }
    for (const f of this.region.length ? this.clipped || [] : []) {
      if (f.type === "polygon") features.push(G.regionToGeoJSON([f.poly.map((r) => r.map(G.unproject))], { kind: f.kind, name: f.name, osm_way: f.id, ...(f.kind === "building" ? { height_m: +this.heightOf(f).toFixed(2) } : {}) }));
      else features.push({ type: "Feature", properties: { kind: f.kind, name: f.name, osm_way: f.id }, geometry: { type: "LineString", coordinates: f.coords.map(G.unproject) } });
    }
    return JSON.stringify({ type: "FeatureCollection", features, properties: { source: "© OpenStreetMap contributors", generator: "OMNIA" } }, null, 1);
  }
  exportSVG() {
    if (!this.region.length) return null;
    const [x0, y0, x1, y1] = this.regionBBox();
    const W = 1024, s = W / Math.max(x1 - x0, y1 - y0);
    const P = ([x, y]) => `${((x - x0) * s).toFixed(2)},${((y1 - y) * s).toFixed(2)}`;
    const ringPath = (r) => "M" + r.map(P).join("L") + "Z";
    const items = (this.clipped || []).map((f) => f.type === "polygon"
      ? `<path class="${f.kind}" d="${f.poly.map(ringPath).join("")}"/>`
      : `<path class="${f.kind} line" d="M${f.coords.map(P).join("L")}"/>`).join("\n");
    const sel = this.region.map((p) => `<path class="selection" d="${p.map(ringPath).join("")}"/>`).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${((x1 - x0) * s).toFixed(0)} ${((y1 - y0) * s).toFixed(0)}"><style>path{fill-rule:evenodd;stroke-linejoin:round}.building{fill:#dfe6ef22;stroke:#e8eef6;stroke-width:.8}.water{fill:#9fb7d033;stroke:#9fb7d0}.park{fill:#ffffff0d;stroke:#7d8794}.line{fill:none;stroke:#aab4c0;stroke-width:1}.selection{fill:none;stroke:#fff;stroke-width:1.5;stroke-dasharray:4 3}</style>${sel}\n${items}</svg>`;
  }
  async exportPNG() {
    if (!this.region.length) return null;
    const [x0, y0, x1, y1] = this.regionBBox();
    const W = 2048, s = W / Math.max(x1 - x0, y1 - y0);
    const c = new OffscreenCanvas(Math.max(1, Math.round((x1 - x0) * s)), Math.max(1, Math.round((y1 - y0) * s)));
    const g = c.getContext("2d");
    const T = ([x, y]) => [(x - x0) * s, (y1 - y) * s];
    if (!this.clipped) { this.isolate = true; this.recomputeClip(); }
    this.paintFeatures(g, this.clipped || [], T, 2);
    return c.convertToBlob({ type: "image/png" });
  }

  // ── rendering ──
  draw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(); });
  }
  render() {
    const g = this.ctx, { w, h, dpr } = this;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    this.drawGrid(g);
    const T = (p) => this.toScreen(p);
    const vr = this.viewRing(); const xs = vr.map((p) => p[0]), ys = vr.map((p) => p[1]);
    const vb = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const visible = (f) => !this.hidden.has(f.id) && !(f.bbox[2] < vb[0] || f.bbox[0] > vb[2] || f.bbox[3] < vb[1] || f.bbox[1] > vb[3]);
    if (this.isolate && this.clipped) {
      g.globalAlpha = 0.08; this.paintFeatures(g, this.features.filter(visible), T, 1); g.globalAlpha = 1;
      this.paintFeatures(g, this.clipped, T, 1.25);
    } else {
      this.paintFeatures(g, this.features.filter(visible), T, 1);
    }
    // selection
    if (this.region.length) {
      g.save();
      g.beginPath();
      for (const poly of this.region) for (const ring of poly) this.tracePath(g, ring, T, true);
      g.fillStyle = "rgba(255,255,255,0.06)"; g.fill("evenodd");
      g.setLineDash([5, 4]); g.strokeStyle = "rgba(255,255,255,0.95)"; g.lineWidth = 1.2; g.stroke();
      g.setLineDash([]);
      if (this.tool === "edit") {
        g.fillStyle = "#fff";
        for (const poly of this.region) for (const ring of poly) for (const p of ring) { const [sx, sy] = T(p); g.fillRect(sx - 3, sy - 3, 6, 6); }
      }
      g.restore();
    }
    if (this.draft && this.draft.length) {
      g.beginPath(); this.tracePath(g, this.draft, T, this.tool !== "polygon");
      g.strokeStyle = this.op === "subtract" ? "#ff9b9b" : "#ffffff"; g.lineWidth = 1.4; g.stroke();
      if (this.tool === "polygon") for (const p of this.draft) { const [sx, sy] = T(p); g.strokeRect(sx - 4, sy - 4, 8, 8); }
    }
    this.drawScale(g);
  }
  tracePath(g, pts, T, close) {
    pts.forEach((p, i) => { const [x, y] = T(p); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    if (close) g.closePath();
  }
  paintFeatures(g, list, T, k) {
    const order = { park: 0, water: 1, waterway: 2, road: 3, rail: 4, building: 5 };
    const sorted = list.slice().sort((a, b) => order[a.kind] - order[b.kind]);
    for (const f of sorted) {
      g.beginPath();
      if (f.type === "polygon") {
        const rings = f.poly || [f.coords];
        for (const r of rings) this.tracePath(g, r, T, true);
        if (f.kind === "building" && (this.selectedIds.has(f.id) || this.inspected === f.id)) { g.fillStyle = "rgba(255,255,255,0.22)"; g.strokeStyle = "#fff"; g.lineWidth = 1.4 * k; }
        else if (f.kind === "building") { g.fillStyle = "rgba(220,228,238,0.07)"; g.strokeStyle = "rgba(232,238,246,0.75)"; g.lineWidth = 0.7 * k; }
        else if (f.kind === "water") { g.fillStyle = "rgba(150,175,205,0.16)"; g.strokeStyle = "rgba(160,185,210,0.6)"; g.lineWidth = 0.8 * k; }
        else { g.fillStyle = "rgba(255,255,255,0.025)"; g.strokeStyle = "rgba(140,150,160,0.45)"; g.lineWidth = 0.6 * k; }
        g.fill("evenodd"); g.stroke();
      } else {
        this.tracePath(g, f.coords, T, false);
        const major = /motorway|trunk|primary|secondary/.test(f.highway || "");
        g.strokeStyle = f.kind === "waterway" ? "rgba(160,185,210,0.6)" : f.kind === "rail" ? "rgba(170,170,170,0.5)" : major ? "rgba(210,216,224,0.55)" : "rgba(160,168,178,0.3)";
        g.lineWidth = (major ? 1.3 : 0.6) * k;
        if (f.kind === "rail") g.setLineDash([3, 3]);
        g.stroke(); g.setLineDash([]);
      }
    }
  }
  drawGrid(g) {
    const step = this.niceStep(this.view.res * 90);
    const vr = this.viewRing(); const xs = vr.map((p) => p[0]), ys = vr.map((p) => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    g.lineWidth = 0.5;
    for (let x = Math.floor(x0 / step) * step; x <= x1; x += step) {
      g.strokeStyle = Math.round(x / step) % 5 === 0 ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.035)";
      g.beginPath(); const a = this.toScreen([x, y0]), b = this.toScreen([x, y1]); g.moveTo(...a); g.lineTo(...b); g.stroke();
    }
    for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) {
      g.strokeStyle = Math.round(y / step) % 5 === 0 ? "rgba(255,255,255,0.08)" : "rgba(255,255,255,0.035)";
      g.beginPath(); const a = this.toScreen([x0, y]), b = this.toScreen([x1, y]); g.moveTo(...a); g.lineTo(...b); g.stroke();
    }
  }
  niceStep(v) { const p = 10 ** Math.floor(Math.log10(v)); const m = v / p; return (m < 2 ? 1 : m < 5 ? 2 : 5) * p; }
  drawScale(g) {
    // Mercator distortion: ground meters per pixel = res * cos(lat)
    const lat = G.unproject([this.view.cx, this.view.cy])[1];
    const mpp = this.view.res * Math.cos((lat * Math.PI) / 180);
    const len = this.niceStep(mpp * 110); const px = len / mpp;
    const x = 16, y = this.h - 18;
    g.strokeStyle = "rgba(255,255,255,0.7)"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(x, y - 4); g.lineTo(x, y); g.lineTo(x + px, y); g.lineTo(x + px, y - 4); g.stroke();
    g.fillStyle = "rgba(255,255,255,0.7)"; g.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
    g.fillText(len >= 1000 ? len / 1000 + " km" : len + " m", x + px + 6, y);
  }

  // ── interaction ──
  bindInput() {
    const c = this.canvas;
    c.style.touchAction = "none";
    const pos = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, pos(e));
      if (this.pointers.size === 2) { this.draft = this.tool === "polygon" ? this.draft : null; this.gesture = this.twoFinger(); return; }
      const p = pos(e), w = this.toWorld(p);
      this.down = { p, w, view: { ...this.view }, t: performance.now() };
      clearTimeout(this.pressTimer);
      if (this.tool === "pan") this.pressTimer = setTimeout(() => {
        if (!this.down || this.down.panning || this.pointers.size !== 1) return;
        const hit = [...this.features].reverse().find((f) => f.kind === "building" && f.type === "polygon" && !this.hidden.has(f.id) && G.pointInRing(this.down.w, f.coords));
        if (hit) { this.down.longPress = true; this.inspected = hit.id; this.log({ kind: "map.inspect", ok: true, detail: hit.name || "#" + hit.id }); this.draw(); this.onChange(); }
      }, 550);
      if (this.tool === "lasso" || this.tool === "brush") this.draft = [w];
      if (this.tool === "rect") this.draft = [w, w, w, w];
      if (this.tool === "edit") this.dragVertex = this.nearestVertex(p);
      if (this.tool === "brush") this.brushStamps = [w];
    });
    c.addEventListener("pointermove", (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.set(e.pointerId, pos(e));
      if (this.pointers.size === 2 && this.gesture) { this.applyTwoFinger(); return; }
      if (!this.down) return;
      const p = pos(e), w = this.toWorld(p);
      if (this.tool === "pan" || this.tool === "point" || this.tool === "polygon") {
        if (Math.hypot(p[0] - this.down.p[0], p[1] - this.down.p[1]) > 6 || this.down.panning) {
          this.down.panning = true;
          const start = this.toWorldWith(this.down.view, this.down.p), now = this.toWorldWith(this.down.view, p);
          this.view.cx = this.down.view.cx - (now[0] - start[0]); this.view.cy = this.down.view.cy - (now[1] - start[1]);
          this.draw();
        }
      } else if (this.tool === "lasso") { this.draft.push(w); this.draw(); }
      else if (this.tool === "brush") { this.draft.push(w); this.brushStamps.push(w); this.draw(); }
      else if (this.tool === "rect") { const a = this.down.w; this.draft = [a, this.toWorld([p[0], this.down.p[1]]), w, this.toWorld([this.down.p[0], p[1]])]; this.draw(); }
      else if (this.tool === "edit" && this.dragVertex) { const [pi, ri, vi] = this.dragVertex; this.region[pi][ri][vi] = w; this.draw(); }
    });
    const up = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.gesture = null;
      if (!this.down) return;
      const d = this.down; this.down = null;
      clearTimeout(this.pressTimer);
      const p = pos(e);
      if (d.panning || d.longPress) { this.onChange(); return; }
      if (this.tool === "pan" && e.pointerType === "touch") {
        const now = performance.now(), last = this.lastTap;
        this.lastTap = { t: now, p };
        if (last && now - last.t < 320 && Math.hypot(p[0] - last.p[0], p[1] - last.p[1]) < 30) { this.lastTap = null; this.zoomAt(p, 0.5); return; }
      }
      if (this.tool === "polygon") {
        const w = this.toWorld(p);
        this.draft = this.draft || [];
        if (this.draft.length >= 3) { const [fx, fy] = this.toScreen(this.draft[0]); if (Math.hypot(fx - p[0], fy - p[1]) < 16) return this.finishPolygon(); }
        this.draft.push(w); this.draw(); this.onChange();
      } else if (this.tool === "lasso" || this.tool === "rect") {
        const ring = this.tool === "lasso" ? G.simplifyLine(this.draft, this.view.res * 1.5) : this.draft;
        this.draft = null; this.applyRing(ring, this.tool === "lasso" ? "lasso" : "rectangle"); this.draw();
      } else if (this.tool === "brush") {
        this.draft = null; this.applyBrush(); this.draw();
      } else if (this.tool === "point") {
        const w = this.toWorld(p);
        const hit = [...this.features].reverse().find((f) => f.type === "polygon" && f.kind === "building" && !this.hidden.has(f.id) && G.pointInRing(w, f.coords));
        if (!hit) this.log({ kind: "map.select", ok: false, detail: "Aucun bâtiment sous le point" });
        else { this.inspected = hit.id; this.toggleBuilding(hit.id); }
      } else if (this.tool === "edit" && this.dragVertex) {
        // The pre-drag snapshot was pushed by nearestVertex().
        this.dragVertex = null; this.redoStack = [];
        this.recomputeClip(); this.log({ kind: "map.select", ok: true, detail: "sommet déplacé" });
        this.draw(); this.onChange();
      }
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("wheel", (e) => { e.preventDefault(); this.zoomAt(pos(e), Math.exp(e.deltaY * 0.0015)); }, { passive: false });
    c.addEventListener("dblclick", (e) => { if (this.tool === "polygon") this.finishPolygon(); else this.zoomAt(pos(e), 0.5); });
  }
  toWorldWith(view, p) { const saved = this.view; this.view = view; const w = this.toWorld(p); this.view = saved; return w; }
  zoomAt(p, factor) {
    const before = this.toWorld(p);
    this.view.res = Math.min(2000, Math.max(0.08, this.view.res * factor));
    const after = this.toWorld(p);
    this.view.cx += before[0] - after[0]; this.view.cy += before[1] - after[1];
    this.draw(); this.onChange();
  }
  twoFinger() {
    const [a, b] = [...this.pointers.values()];
    return { a, b, view: { ...this.view }, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], dist: Math.hypot(b[0] - a[0], b[1] - a[1]), ang: Math.atan2(b[1] - a[1], b[0] - a[0]) };
  }
  applyTwoFinger() {
    const g0 = this.gesture, [a, b] = [...this.pointers.values()];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]), ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const anchor = this.toWorldWith(g0.view, g0.mid);
    this.view.res = Math.min(2000, Math.max(0.08, g0.view.res * (g0.dist / Math.max(dist, 1))));
    this.view.rot = g0.view.rot + (ang - g0.ang);
    this.view.cx = g0.view.cx; this.view.cy = g0.view.cy;
    const now = this.toWorld(mid);
    this.view.cx += anchor[0] - now[0]; this.view.cy += anchor[1] - now[1];
    this.down = null;
    this.draw(); this.onChange();
  }
  nearestVertex(p) {
    let best = null, bd = 18;
    this.region.forEach((poly, pi) => poly.forEach((ring, ri) => ring.forEach((v, vi) => {
      const [sx, sy] = this.toScreen(v); const d = Math.hypot(sx - p[0], sy - p[1]);
      if (d < bd) { bd = d; best = [pi, ri, vi]; }
    })));
    if (best) this.undoStack.push(this.snapshot());
    return best;
  }
  finishPolygon() {
    const ring = this.draft; this.draft = null;
    if (ring && ring.length >= 3) this.applyRing(ring, "polygone");
    this.draw(); this.onChange();
  }
  applyBrush() {
    const r = this.view.res * 22;
    const stamps = G.simplifyLine(this.brushStamps || [], r * 0.6);
    let region = this.region;
    const before = this.snapshot();
    try {
      for (const [x, y] of stamps) {
        const circle = Array.from({ length: 14 }, (_, i) => [x + r * Math.cos((i / 14) * 2 * Math.PI), y + r * Math.sin((i / 14) * 2 * Math.PI)]);
        region = this.op === "subtract" ? G.regionSubtract(region, circle) : region.length ? G.regionUnion(region, circle) : [[circle]];
      }
    } catch (err) { this.log({ kind: "map.select", ok: false, detail: "Pinceau : " + err.message }); return; }
    this.region = JSON.parse(before);
    this.commit(region, `pinceau (${stamps.length} touches)`);
  }
  setTool(tool) { this.tool = tool; this.draft = null; this.draw(); this.onChange(); }
  setOp(op) { this.op = op; this.onChange(); }
  rotate(delta) { this.view.rot += delta; this.draw(); this.onChange(); }
  resetNorth() { this.view.rot = 0; this.draw(); this.onChange(); }

  // ── session persistence (IndexedDB via the app) ──
  sessionSnapshot() {
    return {
      v: 1, savedAt: Date.now(), view: { ...this.view },
      features: this.features.map(({ id, kind, type, coords, bbox, name, highway, height, heightSource }) => ({ id, kind, type, coords, bbox, name, highway, height, heightSource })),
      edits: this.features.filter((f) => f.heightOverride != null).map((f) => [f.id, f.heightOverride]),
      hidden: [...this.hidden], selectedIds: [...this.selectedIds], region: this.region, isolate: this.isolate, loadedKeys: [...this.loadedKeys]
    };
  }
  restoreSession(s) {
    if (!s || s.v !== 1 || !Array.isArray(s.features)) return false;
    this.features = s.features;
    const edits = new Map(s.edits || []);
    for (const f of this.features) if (edits.has(f.id)) f.heightOverride = edits.get(f.id);
    this.hidden = new Set(s.hidden || []); this.selectedIds = new Set(s.selectedIds || []);
    this.region = Array.isArray(s.region) ? s.region : []; this.isolate = !!s.isolate;
    this.loadedKeys = new Set(s.loadedKeys || []);
    if (s.view) Object.assign(this.view, { cx: s.view.cx, cy: s.view.cy, res: s.view.res, rot: s.view.rot || 0 });
    this.recomputeClip(); this.setStatus("ready", `${this.features.length} géométries (session restaurée)`); this.draw();
    return true;
  }

  // ── persistence of named selections (geometry only, no personal data) ──
  saveSelection(name) {
    const all = this.savedSelections();
    all[name] = { region: this.regionLonLat(), savedAt: new Date().toISOString() };
    try { localStorage.setItem("omnia.map.selections", JSON.stringify(all)); return true; } catch { return false; }
  }
  savedSelections() { try { return JSON.parse(localStorage.getItem("omnia.map.selections")) || {}; } catch { return {}; } }
  restoreSelection(name) {
    const s = this.savedSelections()[name]; if (!s) return false;
    this.commit(s.region.map((poly) => poly.map((ring) => ring.map(G.project))), "sélection restaurée : " + name);
    const [x0, y0, x1, y1] = this.regionBBox();
    this.view.cx = (x0 + x1) / 2; this.view.cy = (y0 + y1) / 2;
    this.view.res = Math.max((x1 - x0) / (this.w * 0.7), (y1 - y0) / (this.h * 0.7), 0.3);
    this.draw(); return true;
  }
}
