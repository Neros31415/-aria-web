import test from "node:test";
import assert from "node:assert/strict";
import { writeGLB, readGLB } from "../omnia/glb.js";

test("GLB writer produces a valid binary glTF with per-object nodes, bounds and extras", () => {
  // Two triangles of a 10 m tall wall (map coords: x east, y north, z up)
  const wall = { name: "Tour test", extras: { osm_way: 41, height_m: 10 }, positions: [0, 0, 0, 5, 0, 0, 5, 0, 10, 0, 0, 0, 5, 0, 10, 0, 0, 10], normals: Array(6).fill([0, -1, 0]).flat() };
  const roof = { name: "toit", positions: [0, 0, 10, 5, 0, 10, 5, 3, 10], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1] };
  const bytes = writeGLB([wall, roof], { extras: { origin_lonlat: [2.3376, 48.8606] } });
  assert.equal(bytes.length % 4, 0);
  const { json, bin } = readGLB(bytes);
  assert.equal(json.asset.version, "2.0");
  assert.deepEqual(json.nodes.map((n) => n.name), ["Tour test", "toit"]);
  assert.deepEqual(json.nodes[0].extras, { osm_way: 41, height_m: 10 });
  assert.deepEqual(json.scenes[0].extras.origin_lonlat, [2.3376, 48.8606]);
  const posAcc = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
  assert.equal(posAcc.count, 6);
  assert.deepEqual(posAcc.max, [5, 10, 0]); // Y-up: height becomes Y, north becomes -Z
  assert.deepEqual(posAcc.min, [0, 0, 0]);
  const bv = json.bufferViews[posAcc.bufferView];
  const f = new Float32Array(bin.slice(bv.byteOffset, bv.byteOffset + bv.byteLength).buffer);
  assert.deepEqual([...f.slice(6, 9)], [5, 10, 0]);
  const roofNormal = json.bufferViews[json.accessors[json.meshes[1].primitives[0].attributes.NORMAL].bufferView];
  assert.deepEqual([...new Float32Array(bin.slice(roofNormal.byteOffset, roofNormal.byteOffset + 12).buffer)], [0, 1, 0]);
});

test("GLB reader rejects corrupt files", () => {
  const bytes = writeGLB([{ name: "t", positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1] }]);
  const bad = bytes.slice(); bad[0] = 0;
  assert.throws(() => readGLB(bad));
  assert.throws(() => readGLB(bytes.slice(0, bytes.length - 4)));
});
