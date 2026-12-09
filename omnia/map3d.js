// OMNIA 3D geometric renderer — dependency-free WebGL.
// Monochrome extruded architecture, terrain relief wireframe, selection-aware
// isolation (clipped footprints are extruded), GPU picking of individual buildings.
import * as G from "./geo.js";
import { writeGLB } from "./glb.js";

const TERRARIUM = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;

// ── math ──
const M = {
  persp(fovy, aspect, near, far) { const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far); return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]; },
  lookAt(e, c, u) {
    let z = [e[0] - c[0], e[1] - c[1], e[2] - c[2]]; let l = Math.hypot(...z); z = z.map((v) => v / l);
    let x = [u[1] * z[2] - u[2] * z[1], u[2] * z[0] - u[0] * z[2], u[0] * z[1] - u[1] * z[0]]; l = Math.hypot(...x); x = x.map((v) => v / l);
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -(x[0] * e[0] + x[1] * e[1] + x[2] * e[2]), -(y[0] * e[0] + y[1] * e[1] + y[2] * e[2]), -(z[0] * e[0] + z[1] * e[1] + z[2] * e[2]), 1];
  },
  mul(a, b) { const o = new Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; o[i * 4 + j] = s; } return o; },
  inv(m) {
    const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    const d = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
    return [(a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
      (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
      (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
      (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d];
  },
  xform(m, [x, y, z, w]) { return [m[0] * x + m[4] * y + m[8] * z + m[12] * w, m[1] * x + m[5] * y + m[9] * z + m[13] * w, m[2] * x + m[6] * y + m[10] * z + m[14] * w, m[3] * x + m[7] * y + m[11] * z + m[15] * w]; }
};

/** Ear clipping for a simple ring (CCW or CW). Returns triangle index triples. */
export function triangulate(ring) {
  const n = ring.length; if (n < 3) return [];
  const idx = [...Array(n).keys()];
  if (G.ringArea(ring) < 0) idx.reverse();
  const tris = [];
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inTri = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  let guard = n * n;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i + idx.length - 1) % idx.length], i1 = idx[i], i2 = idx[(i + 1) % idx.length];
      const a = ring[i0], b = ring[i1], c = ring[i2];
      if (cross(a, b, c) <= 0) continue;
      let ear = true;
      for (const j of idx) { if (j === i0 || j === i1 || j === i2) continue; if (inTri(ring[j], a, b, c)) { ear = false; break; } }
      if (!ear) continue;
      tris.push([i0, i1, i2]); idx.splice(i, 1); clipped = true; break;
    }
    if (!clipped) break; // degenerate remainder: stop rather than loop
  }
  if (idx.length === 3) tris.push([idx[0], idx[1], idx[2]]);
  return tris;
}

const VS = `attribute vec3 p;attribute vec3 n;attribute vec3 id;attribute float s;uniform mat4 vp;uniform float pick;varying float shade;varying vec3 vid;varying float depth;varying float vs;
void main(){vec4 c=vp*vec4(p,1.);gl_Position=c;depth=c.w;vid=id;vs=s;vec3 L=normalize(vec3(-.45,-.6,.75));shade=.30+.70*max(dot(normalize(n),L),0.);}`;
const FS = `precision mediump float;varying float shade;varying vec3 vid;varying float depth;varying float vs;uniform float pick;uniform vec3 hi;uniform float fogFar;
void main(){if(pick>.5){gl_FragColor=vec4(vid,1.);return;}float sel=distance(vid,hi)<.002?1.:0.;
float g=shade*(.42+vs*.28)+vs*.12+sel*.45;float fog=clamp(depth/fogFar,0.,1.);gl_FragColor=vec4(vec3(g)*(1.-fog*.8),1.);}`;
const LVS = `attribute vec3 p;attribute float a;uniform mat4 vp;varying float va;varying float depth;void main(){vec4 c=vp*vec4(p,1.);gl_Position=c;va=a;depth=c.w;}`;
const LFS = `precision mediump float;varying float va;varying float depth;uniform float fogFar;void main(){float fog=clamp(depth/fogFar,0.,1.);gl_FragColor=vec4(vec3(1.),va*(1.-fog*.85));}`;

export class Map3D {
  constructor(canvas, map2d, { onPick = () => {}, onLog = () => {} } = {}) {
    this.canvas = canvas; this.map = map2d; this.onPick = onPick; this.log = onLog;
    const gl = canvas.getContext("webgl", { antialias: true, alpha: true, preserveDrawingBuffer: false });
    this.gl = gl;
    if (!gl) { this.unsupported = true; return; }
    this.prog = this.program(VS, FS); this.lprog = this.program(LVS, LFS);
    this.cam = { pitch: 55, bearing: -20, dist: 900 };
    this.exaggeration = 1.5;
    this.terrain = null; this.relief = true;
    this.buffers = null; this.ids = [];
    this.pointers = new Map();
    this.bindInput();
  }
  program(vs, fs) {
    const gl = this.gl, mk = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); return sh; };
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return p;
  }

  // ── scene ──
  /** Ground meters per mercator unit at the current latitude. */
  scale() { return Math.cos((G.unproject([this.map.view.cx, this.map.view.cy])[1] * Math.PI) / 180); }
  build() {
    if (this.unsupported) return;
    const m = this.map, k = this.scale();
    this.origin = [m.view.cx, m.view.cy];
    const [ox, oy] = this.origin;
    const L = (x, y) => [(x - ox) * k, (y - oy) * k]; // local ground meters
    const tri = [], lines = [];
    this.ids = [];
    const source = m.isolate && m.clipped ? m.clipped : m.features.filter((f) => !m.hidden.has(f.id));
    const isolating = m.isolate && m.clipped;
    let skipped = 0;
    let selFlag = 0, cur = null;
    this.objects = [];
    const pushV = (arr, x, y, z, nx, ny, nz, id) => { arr.push(x, y, z, nx, ny, nz, id[0], id[1], id[2], selFlag); if (cur) { cur.positions.push(x, y, z); cur.normals.push(nx, ny, nz); } };
    for (const f of source) {
      const rings = f.poly || (f.type === "polygon" ? [f.coords] : null);
      if (!rings) { // lines: draw on ground
        const pts = f.coords.map(([x, y]) => L(x, y));
        const z0 = this.elevAt(pts[0]);
        const alpha = f.kind === "road" && /motorway|trunk|primary|secondary/.test(f.highway || "") ? 0.55 : 0.22;
        for (let i = 0; i < pts.length - 1; i++) lines.push(pts[i][0], pts[i][1], this.elevAt(pts[i]) + 0.3, alpha, pts[i + 1][0], pts[i + 1][1], this.elevAt(pts[i + 1]) + 0.3, alpha);
        continue;
      }
      if (f.kind !== "building") { // flat areas: outline on terrain
        for (const r of rings) { const pts = r.map(([x, y]) => L(x, y)); for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; lines.push(a[0], a[1], this.elevAt(a) + 0.2, 0.3, b[0], b[1], this.elevAt(b) + 0.2, 0.3); } }
        continue;
      }
      const pickIndex = this.ids.length + 1; this.ids.push(f.id);
      const id = [(pickIndex & 255) / 255, ((pickIndex >> 8) & 255) / 255, ((pickIndex >> 16) & 255) / 255];
      const h = m.heightOf(f);
      selFlag = m.selectedIds.has(f.id) ? 1 : 0;
      const outer = rings[0].map(([x, y]) => L(x, y));
      const base = Math.min(...outer.map((p) => this.elevAt(p)));
      const top = base + h;
      const tris = triangulate(outer);
      if (!tris.length) { skipped++; continue; }
      cur = { name: f.name || "building-" + f.id, extras: { osm_way: f.id, height_m: +h.toFixed(2), height_source: f.heightOverride != null ? "modifiée" : f.heightSource, clipped: !!f.poly }, positions: [], normals: [] };
      this.objects.push(cur);
      for (const t of tris) for (const i of t) pushV(tri, outer[i][0], outer[i][1], top, 0, 0, 1, id);
      for (const r of rings) {
        const pts = r.map(([x, y]) => L(x, y));
        const ccw = G.ringArea(pts) > 0;
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i], b = pts[(i + 1) % pts.length];
          let nx = b[1] - a[1], ny = -(b[0] - a[0]); const l = Math.hypot(nx, ny) || 1; nx /= l; ny /= l; if (!ccw) { nx = -nx; ny = -ny; }
          pushV(tri, a[0], a[1], base, nx, ny, 0, id); pushV(tri, b[0], b[1], base, nx, ny, 0, id); pushV(tri, b[0], b[1], top, nx, ny, 0, id);
          pushV(tri, a[0], a[1], base, nx, ny, 0, id); pushV(tri, b[0], b[1], top, nx, ny, 0, id); pushV(tri, a[0], a[1], top, nx, ny, 0, id);
          const ea = isolating ? 0.9 : 0.55;
          lines.push(a[0], a[1], top, ea, b[0], b[1], top, ea, a[0], a[1], base, ea * 0.35, a[0], a[1], top, ea * 0.6);
        }
      }
    }
    cur = null;
    // terrain wireframe
    if (this.terrain && this.relief) {
      const { grid, n, size, cx, cy } = this.terrain;
      const step = size / (n - 1);
      const P = (i, j) => { const x = (cx - ox) * k + (i - (n - 1) / 2) * step, y = (cy - oy) * k + (j - (n - 1) / 2) * step; return [x, y, (grid[j * n + i] - this.terrain.ref) * this.exaggeration]; };
      for (let j = 0; j < n; j += 3) for (let i = 0; i < n - 1; i++) { const a = P(i, j), b = P(i + 1, j); lines.push(...a, 0.09, ...b, 0.09); }
      for (let i = 0; i < n; i += 3) for (let j = 0; j < n - 1; j++) { const a = P(i, j), b = P(i, j + 1); lines.push(...a, 0.09, ...b, 0.09); }
    }
    const gl = this.gl;
    const upload = (data) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW); return b; };
    if (this.buffers) { gl.deleteBuffer(this.buffers.tri); gl.deleteBuffer(this.buffers.lines); }
    this.buffers = { tri: upload(tri), triCount: tri.length / 10, lines: upload(lines), lineCount: lines.length / 4 };
    this.stats = { buildings: this.ids.length, triangles: tri.length / 30, segments: lines.length / 8, skipped };
    this.draw();
    return this.stats;
  }
  /** Terrain elevation (m, relative to view center) at local ground coordinates. */
  elevAt([x, y]) {
    const t = this.terrain; if (!t || !this.relief) return 0;
    const k = this.scale(), [ox, oy] = this.origin;
    const step = t.size / (t.n - 1);
    const gx = (x - (t.cx - ox) * k) / step + (t.n - 1) / 2, gy = (y - (t.cy - oy) * k) / step + (t.n - 1) / 2;
    const i = Math.max(0, Math.min(t.n - 2, Math.floor(gx))), j = Math.max(0, Math.min(t.n - 2, Math.floor(gy)));
    const fx = Math.max(0, Math.min(1, gx - i)), fy = Math.max(0, Math.min(1, gy - j));
    const g = (a, b) => t.grid[b * t.n + a];
    const e = g(i, j) * (1 - fx) * (1 - fy) + g(i + 1, j) * fx * (1 - fy) + g(i, j + 1) * (1 - fx) * fy + g(i + 1, j + 1) * fx * fy;
    return (e - t.ref) * this.exaggeration;
  }

  /** Export the current scene (buildings, isolated cut-out included) as GLB. */
  exportGLB() {
    if (!this.objects?.length) return null;
    const [lon, lat] = G.unproject(this.origin);
    return writeGLB(this.objects, { extras: { origin_lonlat: [+lon.toFixed(6), +lat.toFixed(6)], units: "m", source: "© OpenStreetMap contributors", terrain: this.terrain ? "terrarium" : "none" } });
  }

  /** Load real elevation: a 3×3 block of Terrarium DEM tiles stitched around the view center. */
  async loadTerrain(z = 14, radius = 1) {
    const [lon, lat] = G.unproject([this.map.view.cx, this.map.view.cy]);
    const nt = 2 ** z;
    const cx = Math.floor(((lon + 180) / 360) * nt);
    const cy = Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * nt);
    const span = 2 * radius + 1, T = 256;
    const t0 = performance.now();
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = span * T;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    const load = (x, y) => new Promise((res) => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => res(im); im.onerror = () => res(null); im.src = TERRARIUM(z, x, y); });
    const tiles = [];
    for (let j = -radius; j <= radius; j++) for (let i = -radius; i <= radius; i++) tiles.push(load(cx + i, cy + j).then((im) => ({ i, j, im })));
    const got = await Promise.all(tiles);
    const loaded = got.filter((t) => t.im).length;
    if (!loaded) { this.log({ kind: "map.terrain", ok: false, detail: "tuiles d'élévation indisponibles" }); return false; }
    const center = got.find((t) => t.i === 0 && t.j === 0)?.im;
    for (const t of got) g.drawImage(t.im || center || got.find((x) => x.im).im, (t.i + radius) * T, (t.j + radius) * T, T, T);
    const px = g.getImageData(0, 0, span * T, span * T).data;
    const n = 97, grid = new Float32Array(n * n), W = span * T;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const sx = Math.min(W - 1, Math.round((i / (n - 1)) * (W - 1))), sy = Math.min(W - 1, Math.round(((n - 1 - j) / (n - 1)) * (W - 1)));
      const o = (sy * W + sx) * 4;
      grid[j * n + i] = px[o] * 256 + px[o + 1] + px[o + 2] / 256 - 32768;
    }
    const tileM = (2 * Math.PI * 6378137) / nt;
    const x0 = -Math.PI * 6378137 + (cx - radius) * tileM, y1 = Math.PI * 6378137 - (cy - radius) * tileM;
    const k = this.scale();
    let mn = Infinity, mx = -Infinity; for (const v of grid) { if (v < mn) mn = v; if (v > mx) mx = v; }
    this.terrain = { grid, n, size: span * tileM * k, cx: x0 + (span * tileM) / 2, cy: y1 - (span * tileM) / 2, ref: 0, min: mn, max: mx, tiles: loaded, of: span * span };
    this.terrain.ref = this.sampleRaw(this.map.view.cx, this.map.view.cy);
    this.log({ kind: "map.terrain", ok: loaded === span * span, detail: `relief ${Math.round(mn)}–${Math.round(mx)} m · ${loaded}/${span * span} tuiles`, ms: Math.round(performance.now() - t0) });
    this.build();
    return true;
  }
  /** Raw elevation (m) at a mercator point, bilinear. */
  sampleRaw(mx, my) {
    const t = this.terrain, k = this.scale();
    const step = t.size / (t.n - 1);
    const gx = ((mx - t.cx) * k) / step + (t.n - 1) / 2, gy = ((my - t.cy) * k) / step + (t.n - 1) / 2;
    const i = Math.max(0, Math.min(t.n - 2, Math.floor(gx))), j = Math.max(0, Math.min(t.n - 2, Math.floor(gy)));
    const fx = Math.max(0, Math.min(1, gx - i)), fy = Math.max(0, Math.min(1, gy - j)), q = (a, b) => t.grid[b * t.n + a];
    return q(i, j) * (1 - fx) * (1 - fy) + q(i + 1, j) * fx * (1 - fy) + q(i, j + 1) * (1 - fx) * fy + q(i + 1, j + 1) * fx * fy;
  }

  // ── camera ──
  matrices() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const { pitch, bearing, dist } = this.cam;
    const [ox, oy] = this.origin || [this.map.view.cx, this.map.view.cy];
    const k = this.scale();
    const tx = (this.map.view.cx - ox) * k, ty = (this.map.view.cy - oy) * k;
    const pr = (pitch * Math.PI) / 180, br = (bearing * Math.PI) / 180;
    const eye = [tx + dist * Math.sin(pr) * Math.sin(br), ty - dist * Math.sin(pr) * Math.cos(br), dist * Math.cos(pr)];
    const view = M.lookAt(eye, [tx, ty, 0], [0, 0, 1]);
    const proj = M.persp(0.75, w / Math.max(h, 1), Math.max(1, dist / 100), dist * 12);
    return { vp: M.mul(proj, view), eye, w, h };
  }
  groundAt(sx, sy) {
    const { vp, w, h } = this.matrices();
    const inv = M.inv(vp);
    const nx = (sx / w) * 2 - 1, ny = 1 - (sy / h) * 2;
    const a = M.xform(inv, [nx, ny, -1, 1]), b = M.xform(inv, [nx, ny, 1, 1]);
    const p0 = a.slice(0, 3).map((v) => v / a[3]), p1 = b.slice(0, 3).map((v) => v / b[3]);
    const t = p0[2] / (p0[2] - p1[2]);
    if (!(t > 0)) return null;
    return [p0[0] + t * (p1[0] - p0[0]), p0[1] + t * (p1[1] - p0[1])];
  }

  // ── render ──
  draw() { if (this._raf || this.unsupported) return; this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(false); }); }
  render(pick) {
    const gl = this.gl, dpr = Math.min(devicePixelRatio || 1, 2);
    const W = Math.round(this.canvas.clientWidth * dpr), H = Math.round(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
    if (!this.buffers) this.build();
    const { vp } = this.matrices();
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, pick ? 1 : 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    const fogFar = this.cam.dist * 4;
    // solids
    gl.useProgram(this.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.tri);
    const loc = (n) => gl.getAttribLocation(this.prog, n);
    [["p", 0, 3], ["n", 3, 3], ["id", 6, 3], ["s", 9, 1]].forEach(([n, off, size]) => { const l = loc(n); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, gl.FLOAT, false, 40, off * 4); });
    gl.uniformMatrix4fv(gl.getUniformLocation(this.prog, "vp"), false, vp);
    gl.uniform1f(gl.getUniformLocation(this.prog, "pick"), pick ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(this.prog, "fogFar"), fogFar);
    const hiIdx = this.ids.indexOf(this.map.inspected) + 1;
    gl.uniform3f(gl.getUniformLocation(this.prog, "hi"), hiIdx ? (hiIdx & 255) / 255 : -1, ((hiIdx >> 8) & 255) / 255, ((hiIdx >> 16) & 255) / 255);
    gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, this.buffers.triCount);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    for (const n of ["p", "n", "id", "s"]) gl.disableVertexAttribArray(loc(n));
    if (pick) return;
    // luminous edges + terrain
    gl.useProgram(this.lprog);
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.lines);
    const lp = gl.getAttribLocation(this.lprog, "p"), la = gl.getAttribLocation(this.lprog, "a");
    gl.enableVertexAttribArray(lp); gl.vertexAttribPointer(lp, 3, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(la); gl.vertexAttribPointer(la, 1, gl.FLOAT, false, 16, 12);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.lprog, "vp"), false, vp);
    gl.uniform1f(gl.getUniformLocation(this.lprog, "fogFar"), fogFar);
    gl.drawArrays(gl.LINES, 0, this.buffers.lineCount);
    gl.disableVertexAttribArray(lp); gl.disableVertexAttribArray(la);
    gl.disable(gl.BLEND);
  }
  pickAt(sx, sy) {
    if (this.unsupported) return null;
    const gl = this.gl, dpr = this.canvas.width / this.canvas.clientWidth;
    this.render(true);
    const px = new Uint8Array(4);
    gl.readPixels(Math.round(sx * dpr), Math.round(this.canvas.height - sy * dpr), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    this.render(false);
    const idx = px[0] + (px[1] << 8) + (px[2] << 16);
    return idx > 0 ? this.ids[idx - 1] ?? null : null;
  }

  // ── interaction ──
  bindInput() {
    const c = this.canvas; c.style.touchAction = "none";
    const pos = (e) => { const r = c.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId); this.pointers.set(e.pointerId, pos(e));
      const p = pos(e);
      this.down = { p, ground: this.groundAt(...p), view: { ...this.map.view }, cam: { ...this.cam }, rotate: e.button === 2 || e.shiftKey, moved: false };
      if (this.pointers.size === 2) this.down.two = this.twoState();
    });
    c.addEventListener("pointermove", (e) => {
      if (!this.pointers.has(e.pointerId) || !this.down) return;
      this.pointers.set(e.pointerId, pos(e));
      const p = pos(e), d = this.down;
      if (Math.hypot(p[0] - d.p[0], p[1] - d.p[1]) > 5) d.moved = true;
      if (this.pointers.size === 2 && d.two) {
        const now = this.twoState();
        this.cam.dist = Math.max(80, Math.min(20000, d.cam.dist * (d.two.dist / Math.max(now.dist, 1))));
        this.cam.bearing = d.cam.bearing - ((now.ang - d.two.ang) * 180) / Math.PI;
        this.cam.pitch = Math.max(5, Math.min(80, d.cam.pitch - (now.mid[1] - d.two.mid[1]) * 0.25));
      } else if (d.rotate) {
        this.cam.bearing = d.cam.bearing + (p[0] - d.p[0]) * 0.3;
        this.cam.pitch = Math.max(5, Math.min(80, d.cam.pitch - (p[1] - d.p[1]) * 0.25));
      } else if (d.ground) {
        const saved = { ...this.map.view }; this.map.view.cx = d.view.cx; this.map.view.cy = d.view.cy;
        const g = this.groundAt(...p); this.map.view.cx = saved.cx; this.map.view.cy = saved.cy;
        if (g) { const k = this.scale(); this.map.view.cx = d.view.cx - (g[0] - d.ground[0]) / k; this.map.view.cy = d.view.cy - (g[1] - d.ground[1]) / k; }
      }
      this.draw();
    });
    const up = (e) => {
      this.pointers.delete(e.pointerId);
      const d = this.down; if (this.pointers.size === 0) this.down = null;
      if (d && !d.moved && !d.two) { const id = this.pickAt(...pos(e)); this.onPick(id); }
      if (d && d.two && this.pointers.size === 1) this.down = null;
    };
    c.addEventListener("pointerup", up); c.addEventListener("pointercancel", up);
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("wheel", (e) => { e.preventDefault(); this.cam.dist = Math.max(80, Math.min(20000, this.cam.dist * Math.exp(e.deltaY * 0.0015))); this.draw(); }, { passive: false });
  }
  twoState() { const [a, b] = [...this.pointers.values()]; return { dist: Math.hypot(b[0] - a[0], b[1] - a[1]), ang: Math.atan2(b[1] - a[1], b[0] - a[0]), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; }
  setPitch(d) { this.cam.pitch = Math.max(5, Math.min(80, this.cam.pitch + d)); this.draw(); }
  rotate(d) { this.cam.bearing += d; this.draw(); }
}
