import test from "node:test";
import assert from "node:assert/strict";
import * as G from "../omnia/geo.js";

const area = (region) => region.reduce((s, p) => s + Math.abs(G.ringArea(p[0])) - p.slice(1).reduce((h, r) => h + Math.abs(G.ringArea(r)), 0), 0);
const sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6 * Math.max(1, Math.abs(b)), `${msg}: ${a} vs ${b}`);

test("overlapping squares: intersection, union, difference areas are exact", () => {
  const A = sq(0, 0, 2), B = sq(1, 1, 2);
  close(area(G.ringBoolean(A, B, "intersection")), 1, "intersection");
  close(area(G.ringBoolean(A, B, "union")), 7, "union");
  close(area(G.ringBoolean(A, B, "difference")), 3, "difference");
});

test("containment and disjoint cases", () => {
  const big = sq(0, 0, 10), small = sq(2, 2, 2), far = sq(20, 20, 1);
  close(area(G.ringBoolean(big, small, "intersection")), 4, "contained ∩");
  close(area(G.ringBoolean(big, small, "difference")), 96, "hole created");
  assert.equal(G.ringBoolean(big, small, "difference")[0].length, 2, "difference with interior ring yields a hole");
  assert.deepEqual(G.ringBoolean(big, far, "intersection"), []);
  close(area(G.ringBoolean(big, far, "union")), 101, "disjoint ∪");
});

test("shared edges and vertices are handled through perturbation", () => {
  const A = sq(0, 0, 1), B = sq(1, 0, 1);
  close(area(G.ringBoolean(A, B, "union")), 2, "adjacent union");
  assert.ok(area(G.ringBoolean(A, B, "intersection")) < 1e-6);
  const C = sq(0, 0, 1);
  close(area(G.ringBoolean(A, C, "intersection")), 1, "identical");
});

test("concave lasso clipping preserves inclusion–exclusion on random polygons", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const star = (cx, cy, n) => Array.from({ length: n }, (_, i) => {
    const t = (i / n) * Math.PI * 2, r = 1 + rnd() * 2;
    return [cx + r * Math.cos(t), cy + r * Math.sin(t)];
  });
  for (let k = 0; k < 40; k++) {
    const A = star(0, 0, 9 + (k % 7)), B = star(rnd(), rnd(), 7 + (k % 5));
    const a = Math.abs(G.ringArea(A)), b = Math.abs(G.ringArea(B));
    const i = area(G.ringBoolean(A, B, "intersection"));
    const u = area(G.ringBoolean(A, B, "union"));
    const d = area(G.ringBoolean(A, B, "difference"));
    close(i + u, a + b, `inclusion–exclusion #${k}`);
    close(d, a - i, `difference #${k}`);
  }
});

test("region algebra: add, subtract, invert", () => {
  let region = [];
  region = G.regionUnion(region, sq(0, 0, 2));
  region = G.regionUnion(region, sq(1, 0, 2));
  close(area(region), 6, "merged");
  assert.equal(region.length, 1);
  region = G.regionSubtract(region, sq(0.5, 0.5, 1));
  close(area(region), 5, "hole subtracted");
  const inv = G.regionInvert(region, sq(-10, -10, 30));
  close(area(inv), 900 - 5, "inverse");
});

test("polygon features are clipped to a holed selection", () => {
  const selection = G.regionSubtract([[sq(0, 0, 4)]], sq(1, 1, 2));
  const building = [sq(-1, -1, 3)];
  const clipped = G.clipPolygonToRegion(building, selection);
  // building ∩ selection: (0..2)² = 4 minus hole overlap (1..2)² = 1 → 3
  close(area(clipped), 3, "clipped building");
});

test("polylines are cut at selection boundaries", () => {
  const pieces = G.clipLineToRegion([[-1, 0.5], [5, 0.5]], [[sq(0, 0, 1)], [sq(2, 0, 1)]]);
  assert.equal(pieces.length, 2);
  close(pieces[0][0][0], 0, "enter"); close(pieces[0].at(-1)[0], 1, "exit");
  close(pieces[1][0][0], 2, "enter 2");
});

test("geodesic area and perimeter of a 0.01° cell at the equator", () => {
  const cell = [[[0, 0], [0.01, 0], [0.01, 0.01], [0, 0.01]]];
  const a = G.geodesicRegionArea([cell]);
  assert.ok(Math.abs(a - 1_237_900) / 1_237_900 < 0.01, `area ${a}`);
  const p = G.geodesicRegionPerimeter([cell]);
  assert.ok(Math.abs(p - 4452.8) < 10, `perimeter ${p}`);
});

test("projection round-trips and GeoJSON rings are closed", () => {
  const [lon, lat] = G.unproject(G.project([2.3522, 48.8566]));
  close(lon, 2.3522, "lon"); close(lat, 48.8566, "lat");
  const f = G.regionToGeoJSON([[[[0, 0], [1, 0], [1, 1]]]]);
  assert.equal(f.geometry.type, "MultiPolygon");
  assert.deepEqual(f.geometry.coordinates[0][0].at(-1), [0, 0]);
});

test("Douglas–Peucker keeps endpoints and drops collinear points", () => {
  assert.deepEqual(G.simplifyLine([[0, 0], [1, 0.0001], [2, 0], [3, 5]], 0.01), [[0, 0], [2, 0], [3, 5]]);
});

test("ear clipping triangulates concave footprints with exact area", async () => {
  const { triangulate } = await import("../omnia/map3d.js");
  const L = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 3], [0, 3]]; // L-shape, area 6
  for (const ring of [L, L.slice().reverse()]) {
    const tris = triangulate(ring);
    assert.equal(tris.length, ring.length - 2);
    const sum = tris.reduce((s, [a, b, c]) => s + Math.abs(G.ringArea([ring[a], ring[b], ring[c]])), 0);
    close(sum, 6, "triangulated area");
  }
});
