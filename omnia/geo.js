// OMNIA geometry engine — dependency-free, runs in the browser and in Node tests.
// Planar boolean operations (Greiner–Hormann with degeneracy perturbation),
// polyline clipping, geodesic measures and GeoJSON helpers.
// Rings are arrays of [x, y] without a repeated closing point.
// A "polygon" is [outerRing, ...holeRings]; a "region" is an array of polygons.

const EPS = 1e-12;

export function ringArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % n];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

export function normalizeRing(ring) {
  const out = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (!last || Math.abs(last[0] - p[0]) > EPS || Math.abs(last[1] - p[1]) > EPS) out.push([p[0], p[1]]);
  }
  if (out.length > 1) {
    const a = out[0], b = out[out.length - 1];
    if (Math.abs(a[0] - b[0]) <= EPS && Math.abs(a[1] - b[1]) <= EPS) out.pop();
  }
  return out;
}

export function pointInRing(pt, ring) {
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInPolygon(pt, polygon) {
  if (!pointInRing(pt, polygon[0])) return false;
  for (let i = 1; i < polygon.length; i++) if (pointInRing(pt, polygon[i])) return false;
  return true;
}

export function pointInRegion(pt, region) {
  return region.some((poly) => pointInPolygon(pt, poly));
}

function segIntersect(p1, p2, q1, q2) {
  const d = (p2[0] - p1[0]) * (q2[1] - q1[1]) - (p2[1] - p1[1]) * (q2[0] - q1[0]);
  if (Math.abs(d) < EPS) return null;
  const a = ((q1[0] - p1[0]) * (q2[1] - q1[1]) - (q1[1] - p1[1]) * (q2[0] - q1[0])) / d;
  const b = ((q1[0] - p1[0]) * (p2[1] - p1[1]) - (q1[1] - p1[1]) * (p2[0] - p1[0])) / d;
  return { a, b };
}

function makeList(ring) {
  const nodes = ring.map(([x, y]) => ({ x, y, intersect: false, entry: false, visited: false, alpha: 0, neighbor: null, next: null, prev: null }));
  nodes.forEach((n, i) => { n.next = nodes[(i + 1) % nodes.length]; n.prev = nodes[(i - 1 + nodes.length) % nodes.length]; });
  return nodes;
}

function insertBetween(node, start, end) {
  let cur = start.next;
  while (cur !== end && cur.alpha < node.alpha) cur = cur.next;
  node.next = cur; node.prev = cur.prev; cur.prev.next = node; cur.prev = node;
}

function bbox(ring) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of ring) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  return [x0, y0, x1, y1];
}

/** Core Greiner–Hormann on two simple rings. Returns region, or "degenerate". */
function ghCore(subjRing, clipRing, op, scale = 1) {
  const S = makeList(subjRing), C = makeList(clipRing);
  const sVerts = S.slice(), cVerts = C.slice();
  let count = 0;
  for (let i = 0; i < sVerts.length; i++) {
    const s1 = sVerts[i], s2 = sVerts[(i + 1) % sVerts.length];
    for (let j = 0; j < cVerts.length; j++) {
      const c1 = cVerts[j], c2 = cVerts[(j + 1) % cVerts.length];
      const r = segIntersect([s1.x, s1.y], [s2.x, s2.y], [c1.x, c1.y], [c2.x, c2.y]);
      if (!r) {
        // Collinear overlap check → degenerate.
        const cross = (s2.x - s1.x) * (c1.y - s1.y) - (s2.y - s1.y) * (c1.x - s1.x);
        const lenS = Math.hypot(s2.x - s1.x, s2.y - s1.y) || 1e-30;
        if (Math.abs(cross) / lenS < 1e-10 * scale) {
          const within = (p, a, b) => Math.min(a, b) - EPS <= p && p <= Math.max(a, b) + EPS;
          if (within(c1.x, s1.x, s2.x) && within(c1.y, s1.y, s2.y)) return "degenerate";
        }
        continue;
      }
      const { a, b } = r;
      const tol = 1e-10;
      if (a < -tol || a > 1 + tol || b < -tol || b > 1 + tol) continue;
      if (a < tol || a > 1 - tol || b < tol || b > 1 - tol) return "degenerate";
      const x = s1.x + a * (s2.x - s1.x), y = s1.y + a * (s2.y - s1.y);
      const si = { x, y, intersect: true, entry: false, visited: false, alpha: a, neighbor: null };
      const ci = { x, y, intersect: true, entry: false, visited: false, alpha: b, neighbor: null };
      si.neighbor = ci; ci.neighbor = si;
      insertBetween(si, s1, s2);
      insertBetween(ci, c1, c2);
      count++;
    }
  }
  const subjPoly = [subjRing], clipPoly = [clipRing];
  if (count === 0) {
    const sInC = pointInRing(subjRing[0], clipRing);
    const cInS = pointInRing(clipRing[0], subjRing);
    if (op === "intersection") return sInC ? [subjPoly] : cInS ? [clipPoly] : [];
    if (op === "union") return sInC ? [clipPoly] : cInS ? [subjPoly] : [subjPoly, clipPoly];
    /* difference */ return sInC ? [] : cInS ? [[subjRing, clipRing]] : [subjPoly];
  }
  // Phase 2 — entry/exit flags.
  let sStatus = pointInRing([S[0].x, S[0].y], clipRing);
  let cStatus = pointInRing([C[0].x, C[0].y], subjRing);
  if (op === "union") { sStatus = !sStatus; cStatus = !cStatus; }
  if (op === "difference") { sStatus = !sStatus; }
  let n = S[0];
  do { if (n.intersect) { n.entry = !sStatus; sStatus = !sStatus; } n = n.next; } while (n !== S[0]);
  n = C[0];
  do { if (n.intersect) { n.entry = !cStatus; cStatus = !cStatus; } n = n.next; } while (n !== C[0]);
  // Phase 3 — traversal.
  const out = [];
  const findUnvisited = () => { let k = S[0]; do { if (k.intersect && !k.visited) return k; k = k.next; } while (k !== S[0]); return null; };
  let start;
  let guard = 0;
  while ((start = findUnvisited())) {
    let cur = start;
    const ring = [[cur.x, cur.y]];
    do {
      cur.visited = true; cur.neighbor.visited = true;
      if (cur.entry) { do { cur = cur.next; ring.push([cur.x, cur.y]); } while (!cur.intersect); }
      else { do { cur = cur.prev; ring.push([cur.x, cur.y]); } while (!cur.intersect); }
      cur = cur.neighbor;
      if (++guard > 1e6) return "degenerate";
    } while (!cur.visited);
    const clean = normalizeRing(ring);
    if (clean.length >= 3 && Math.abs(ringArea(clean)) > 1e-18) out.push(clean);
  }
  // Union of overlapping rings can produce an outer ring plus interior hole rings.
  if (op === "union" && out.length > 1) {
    const outers = out.filter((r) => !out.some((o) => o !== r && pointInRing(r[0], o)));
    return outers.map((o) => [o, ...out.filter((r) => r !== o && pointInRing(r[0], o))]);
  }
  return out.map((r) => [r]);
}

/** Boolean operation between two simple rings. Robust to shared vertices/edges via perturbation. */
export function ringBoolean(subject, clip, op) {
  const s = normalizeRing(subject), c = normalizeRing(clip);
  if (s.length < 3) return op === "union" && c.length >= 3 ? [[c]] : [];
  if (c.length < 3) return op === "intersection" ? [] : [[s]];
  const [x0, y0, x1, y1] = bbox(s.concat(c));
  const scale = Math.max(x1 - x0, y1 - y0) || 1;
  let shifted = c;
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = ghCore(s, shifted, op, scale);
    if (res !== "degenerate") return res;
    // Deterministic tiny perturbation of the clip ring (≈1e-7 of extent: ~1 mm over 10 km).
    const e = scale * 1e-7 * (attempt + 1);
    shifted = c.map(([x, y], i) => [x + e * Math.cos(i * 2.399 + attempt), y + e * Math.sin(i * 2.399 + attempt)]);
  }
  throw new Error("geometry_degenerate");
}

/** Clip a polygon (with holes) to a region. Returns a region. */
export function clipPolygonToRegion(polygon, region) {
  const out = [];
  for (const sel of region) {
    let pieces = ringBoolean(polygon[0], sel[0], "intersection");
    const holes = [...polygon.slice(1), ...sel.slice(1)];
    for (const hole of holes) {
      pieces = pieces.flatMap((p) => subtractRingFromPolygon(p, hole));
    }
    out.push(...pieces);
  }
  return out;
}

export function subtractRingFromPolygon(polygon, ring) {
  const pieces = ringBoolean(polygon[0], ring, "difference");
  const holes = polygon.slice(1);
  return pieces.map((p) => [p[0], ...p.slice(1), ...holes.filter((h) => pointInRing(h[0], p[0]))]);
}

/** Region-level selection algebra. */
export function regionUnion(region, ring) {
  let merged = [ring];
  let mergedHoles = [];
  const rest = [];
  for (const poly of region) {
    const overlaps = ringBoolean(poly[0], merged[0], "intersection").length > 0;
    if (!overlaps) { rest.push(poly); continue; }
    const u = ringBoolean(poly[0], merged[0], "union");
    merged = [u[0][0]];
    mergedHoles.push(...u[0].slice(1));
    // Holes of the absorbed polygon shrink by the added ring.
    for (const h of poly.slice(1)) mergedHoles.push(...ringBoolean(h, ring, "difference").map((p) => p[0]));
  }
  return [...rest, [merged[0], ...mergedHoles]];
}

export function regionSubtract(region, ring) {
  return region.flatMap((poly) => subtractRingFromPolygon(poly, ring));
}

export function regionIntersect(region, ring) {
  return clipPolygonToRegion([ring], region);
}

export function regionInvert(region, frameRing) {
  let out = [[frameRing]];
  for (const poly of region) {
    out = out.flatMap((p) => subtractRingFromPolygon(p, poly[0]));
    // Holes of the selection become selected again.
    for (const h of poly.slice(1)) out.push([h]);
  }
  return out;
}

/** Clip a polyline to a region; returns an array of polylines strictly inside. */
export function clipLineToRegion(line, region) {
  const rings = region.flatMap((p) => p);
  const pieces = [];
  let current = null;
  for (let i = 0; i < line.length - 1; i++) {
    const p = line[i], q = line[i + 1];
    const ts = [0, 1];
    for (const ring of rings) {
      for (let k = 0; k < ring.length; k++) {
        const r = segIntersect(p, q, ring[k], ring[(k + 1) % ring.length]);
        if (r && r.a > 0 && r.a < 1 && r.b >= 0 && r.b <= 1) ts.push(r.a);
      }
    }
    ts.sort((a, b) => a - b);
    for (let k = 0; k < ts.length - 1; k++) {
      const t0 = ts[k], t1 = ts[k + 1];
      if (t1 - t0 < 1e-12) continue;
      const tm = (t0 + t1) / 2;
      const mid = [p[0] + tm * (q[0] - p[0]), p[1] + tm * (q[1] - p[1])];
      const a = [p[0] + t0 * (q[0] - p[0]), p[1] + t0 * (q[1] - p[1])];
      const b = [p[0] + t1 * (q[0] - p[0]), p[1] + t1 * (q[1] - p[1])];
      if (pointInRegion(mid, region)) {
        if (!current) { current = [a]; pieces.push(current); }
        current.push(b);
      } else current = null;
    }
  }
  return pieces.filter((l) => l.length >= 2);
}

// ── Geodesic measures (WGS84 sphere approximation, same method as common GIS libraries) ──
const R = 6378137;
const rad = (d) => (d * Math.PI) / 180;

export function geodesicRingArea(ringLonLat) {
  const n = ringLonLat.length;
  if (n < 3) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const [l1, p1] = ringLonLat[i], [l2, p2] = ringLonLat[(i + 1) % n];
    total += rad(l2 - l1) * (2 + Math.sin(rad(p1)) + Math.sin(rad(p2)));
  }
  return Math.abs((total * R * R) / 2);
}

export function geodesicRegionArea(regionLonLat) {
  return regionLonLat.reduce((sum, poly) => sum + geodesicRingArea(poly[0]) - poly.slice(1).reduce((s, h) => s + geodesicRingArea(h), 0), 0);
}

export function haversine(a, b) {
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function geodesicRegionPerimeter(regionLonLat) {
  let total = 0;
  for (const poly of regionLonLat) for (const ring of poly) for (let i = 0; i < ring.length; i++) total += haversine(ring[i], ring[(i + 1) % ring.length]);
  return total;
}

// ── Web Mercator projection (meters) ──
export function project([lon, lat]) {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  return [R * rad(lon), R * Math.log(Math.tan(Math.PI / 4 + rad(clamped) / 2))];
}
export function unproject([x, y]) {
  return [(x / R) * (180 / Math.PI), (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI)];
}

/** Douglas–Peucker simplification. */
export function simplifyLine(points, tolerance) {
  if (points.length < 3) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop();
    let maxD = 0, idx = -1;
    const [x1, y1] = points[s], [x2, y2] = points[e];
    const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy || 1e-30;
    for (let i = s + 1; i < e; i++) {
      const t = Math.max(0, Math.min(1, ((points[i][0] - x1) * dx + (points[i][1] - y1) * dy) / len2));
      const d = Math.hypot(points[i][0] - (x1 + t * dx), points[i][1] - (y1 + t * dy));
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolerance && idx > 0) { keep[idx] = 1; stack.push([s, idx], [idx, e]); }
  }
  return points.filter((_, i) => keep[i]);
}

// ── GeoJSON ──
const closeRing = (r) => [...r, r[0]];
export function regionToGeoJSON(regionLonLat, properties = {}) {
  return {
    type: "Feature",
    properties,
    geometry: { type: "MultiPolygon", coordinates: regionLonLat.map((poly) => poly.map(closeRing)) }
  };
}
