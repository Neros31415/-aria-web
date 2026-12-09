// Minimal glTF 2.0 binary (GLB) writer — one node + mesh per object, Y-up meters.
// Input objects: { name, extras, positions: Float32Array|number[] (x,y,z triangles), normals }
// Map convention (x east, y north, z up) is converted to glTF (x, y up, z south).

export function writeGLB(objects, { generator = "OMNIA", extras = {} } = {}) {
  const bufferViews = [], accessors = [], meshes = [], nodes = [];
  const chunks = []; let offset = 0;
  const material = { name: "omnia-monochrome", pbrMetallicRoughness: { baseColorFactor: [0.82, 0.84, 0.87, 1], metallicFactor: 0, roughnessFactor: 0.85 } };
  const push = (arr) => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target: 34962 });
    chunks.push(bytes); offset += bytes.length;
    const pad = (4 - (offset % 4)) % 4; if (pad) { chunks.push(new Uint8Array(pad)); offset += pad; }
    return bufferViews.length - 1;
  };
  for (const o of objects) {
    const n = o.positions.length / 3;
    if (!n || n % 3) continue;
    const pos = new Float32Array(o.positions.length), nor = new Float32Array(o.normals.length);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      const x = o.positions[i * 3], y = o.positions[i * 3 + 1], z = o.positions[i * 3 + 2];
      const p = [x, z, 0 - y + 0];
      pos.set(p, i * 3); nor.set([o.normals[i * 3], o.normals[i * 3 + 2], 0 - o.normals[i * 3 + 1] + 0], i * 3);
      for (let k = 0; k < 3; k++) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k]; }
    }
    const pv = push(pos), nv = push(nor);
    accessors.push({ bufferView: pv, componentType: 5126, count: n, type: "VEC3", min, max });
    accessors.push({ bufferView: nv, componentType: 5126, count: n, type: "VEC3" });
    meshes.push({ name: o.name, primitives: [{ attributes: { POSITION: accessors.length - 2, NORMAL: accessors.length - 1 }, material: 0, mode: 4 }] });
    nodes.push({ name: o.name, mesh: meshes.length - 1, extras: o.extras || {} });
  }
  const gltf = {
    asset: { version: "2.0", generator }, scene: 0,
    scenes: [{ name: "OMNIA", nodes: nodes.map((_, i) => i), extras }],
    nodes, meshes, materials: [material], accessors, bufferViews,
    buffers: [{ byteLength: offset }]
  };
  let json = new TextEncoder().encode(JSON.stringify(gltf));
  const jpad = (4 - (json.length % 4)) % 4;
  if (jpad) { const j = new Uint8Array(json.length + jpad); j.set(json); j.fill(0x20, json.length); json = j; }
  const total = 12 + 8 + json.length + 8 + offset;
  const out = new Uint8Array(total), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, json.length, true); dv.setUint32(16, 0x4e4f534a, true); out.set(json, 20);
  let p = 20 + json.length;
  dv.setUint32(p, offset, true); dv.setUint32(p + 4, 0x004e4942, true); p += 8;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

/** Parse a GLB back (validation helper used by tests and the app's self-check). */
export function readGLB(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67 || dv.getUint32(4, true) !== 2) throw new Error("not a GLB v2");
  if (dv.getUint32(8, true) !== bytes.byteLength) throw new Error("length mismatch");
  const jlen = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== 0x4e4f534a) throw new Error("JSON chunk missing");
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jlen)));
  const blen = dv.getUint32(20 + jlen, true);
  if (dv.getUint32(24 + jlen, true) !== 0x004e4942) throw new Error("BIN chunk missing");
  if (blen !== json.buffers[0].byteLength) throw new Error("buffer length mismatch");
  return { json, bin: bytes.subarray(28 + jlen, 28 + jlen + blen) };
}
