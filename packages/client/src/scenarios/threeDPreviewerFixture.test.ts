/**
 * The generated models are well-formed, textured glTF: a GLB whose header, chunk lengths and JSON
 * agree with its bytes and whose geometry decodes to an outward-facing cube, and a `.gltf` set whose
 * document names the `.bin` and `.png` it ships beside.
 */

import { describe, expect, it } from "vitest";
import { threeDPreviewerFixtureFiles, buildCubeGlb, buildCubeGltfSet, fixturePng } from "./threeDPreviewerFixture.js";

interface Doc {
  buffers: { byteLength: number; uri?: string }[];
  bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[];
  accessors: { bufferView: number; count: number; type: string; componentType: number; min?: number[]; max?: number[] }[];
  meshes: { primitives: { attributes: Record<string, number>; indices: number; material: number }[] }[];
  materials: { pbrMetallicRoughness: { baseColorTexture?: { index: number } } }[];
  textures: { source: number }[];
  images: { bufferView?: number; mimeType?: string; uri?: string }[];
}

/** Read the GLB's document and binary chunk back out of its bytes, checking the container as it goes. */
function unpackGlb(glb: Uint8Array): { json: Doc; bin: Uint8Array } {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  expect(view.getUint32(4, true)).toBe(2);
  expect(view.getUint32(8, true)).toBe(glb.byteLength);
  const jsonLength = view.getUint32(12, true);
  expect(view.getUint32(16, true)).toBe(0x4e4f534a);
  expect(jsonLength % 4).toBe(0);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength))) as Doc;
  const binStart = 20 + jsonLength;
  const binLength = view.getUint32(binStart, true);
  expect(view.getUint32(binStart + 4, true)).toBe(0x004e4942);
  expect(binStart + 8 + binLength).toBe(glb.byteLength);
  expect(json.buffers[0]!.byteLength).toBeLessThanOrEqual(binLength);
  return { json, bin: glb.subarray(binStart + 8, binStart + 8 + json.buffers[0]!.byteLength) };
}

/** The cube's vertices and triangles, decoded through the document's own views and accessors. */
function decodeCube(json: Doc, bin: Uint8Array) {
  const primitive = json.meshes[0]!.primitives[0]!;
  const floats = (accessorIndex: number, width: number) => {
    const accessor = json.accessors[accessorIndex]!;
    const view = json.bufferViews[accessor.bufferView]!;
    expect(view.buffer).toBe(0);
    expect(view.byteOffset + view.byteLength).toBeLessThanOrEqual(bin.byteLength);
    expect(view.byteLength).toBe(accessor.count * width * 4);
    return new Float32Array(bin.buffer.slice(bin.byteOffset + view.byteOffset, bin.byteOffset + view.byteOffset + view.byteLength));
  };
  const indexAccessor = json.accessors[primitive.indices]!;
  const indexView = json.bufferViews[indexAccessor.bufferView]!;
  const indices = new Uint16Array(bin.buffer.slice(bin.byteOffset + indexView.byteOffset, bin.byteOffset + indexView.byteOffset + indexView.byteLength));
  return {
    indices,
    positions: floats(primitive.attributes.POSITION!, 3),
    normals: floats(primitive.attributes.NORMAL!, 3),
    uvs: floats(primitive.attributes.TEXCOORD_0!, 2),
    bounds: json.accessors[primitive.attributes.POSITION!]!,
  };
}

function expectOutwardCube(json: Doc, bin: Uint8Array): void {
  const { indices, positions, normals, uvs, bounds } = decodeCube(json, bin);
  expect(indices.length).toBe(36);
  expect(positions.length).toBe(72);
  expect(uvs.length).toBe(48);
  for (const index of indices) expect(index).toBeLessThan(24);
  for (let vertex = 0; vertex < 24; vertex += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = positions[vertex * 3 + axis]!;
      expect(value).toBeGreaterThanOrEqual(bounds.min![axis]!);
      expect(value).toBeLessThanOrEqual(bounds.max![axis]!);
    }
    // Unit normals, and every vertex on the face its normal names.
    const [nx, ny, nz] = [normals[vertex * 3]!, normals[vertex * 3 + 1]!, normals[vertex * 3 + 2]!];
    expect(Math.abs(nx) + Math.abs(ny) + Math.abs(nz)).toBe(1);
    for (const [component, axis] of [[nx, 0], [ny, 1], [nz, 2]] as const) {
      if (component !== 0) expect(positions[vertex * 3 + axis]).toBe(component > 0 ? bounds.max![axis]! : bounds.min![axis]!);
    }
    expect(uvs[vertex * 2]).toBeGreaterThanOrEqual(0);
    expect(uvs[vertex * 2 + 1]).toBeLessThanOrEqual(1);
  }
  // Counter-clockwise from outside: each triangle's cross product points the way its normal does.
  for (let triangle = 0; triangle < 12; triangle += 1) {
    const [a, b, c] = [indices[triangle * 3]!, indices[triangle * 3 + 1]!, indices[triangle * 3 + 2]!];
    const p = (vertex: number) => [positions[vertex * 3]!, positions[vertex * 3 + 1]!, positions[vertex * 3 + 2]!];
    const [ax, ay, az] = p(a);
    const [bx, by, bz] = p(b);
    const [cx, cy, cz] = p(c);
    const [ux, uy, uz] = [bx - ax, by - ay, bz - az];
    const [vx, vy, vz] = [cx - ax, cy - ay, cz - az];
    const cross = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const dot = cross[0]! * normals[a * 3]! + cross[1]! * normals[a * 3 + 1]! + cross[2]! * normals[a * 3 + 2]!;
    expect(dot).toBeGreaterThan(0);
  }
}

describe("the cadre.3d-previewer fixture", () => {
  it("builds a GLB whose container describes its bytes and whose geometry is an outward-facing textured cube", () => {
    const glb = buildCubeGlb();
    const { json, bin } = unpackGlb(glb);
    expect(json.buffers[0]!.uri).toBeUndefined();
    expectOutwardCube(json, bin);
    // The texture is embedded: an image view inside the one buffer, holding exactly the PNG.
    const image = json.images[0]!;
    expect(image.uri).toBeUndefined();
    expect(image.mimeType).toBe("image/png");
    const view = json.bufferViews[image.bufferView!]!;
    expect(view.target).toBeUndefined();
    expect(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength)).toEqual(fixturePng());
    expect(json.textures[0]!.source).toBe(0);
    expect(json.materials[0]!.pbrMetallicRoughness.baseColorTexture).toEqual({ index: 0 });
  });

  it("builds a .gltf that names its external buffer and image, with a .bin of the declared length", () => {
    const { gltf, bin, image } = buildCubeGltfSet("robot.bin", "robot.png");
    const json = JSON.parse(gltf) as Doc;
    expect(json.buffers[0]!.uri).toBe("robot.bin");
    expect(json.buffers[0]!.byteLength).toBe(bin.byteLength);
    expect(bin.byteLength % 4).toBe(0);
    expect(json.images[0]).toEqual({ uri: "robot.png" });
    expect(image).toEqual(fixturePng());
    expectOutwardCube(json, bin);
  });

  it("lays the models, their resources and the decoys out under the root", () => {
    const files = threeDPreviewerFixtureFiles("C:/work/cadre");
    expect(Object.keys(files).sort()).toEqual([
      "C:/work/cadre/.cadre/scene-assets/fixture.glb",
      "C:/work/cadre/.git/objects/skip.glb",
      "C:/work/cadre/assets/examples/01-orbital-engine.glb",
      "C:/work/cadre/assets/examples/02-neon-bot.glb",
      "C:/work/cadre/assets/examples/03-prismatic-bloom.glb",
      "C:/work/cadre/assets/models/crate.glb",
      "C:/work/cadre/assets/models/robot/robot.bin",
      "C:/work/cadre/assets/models/robot/robot.gltf",
      "C:/work/cadre/assets/models/robot/robot.png",
      "C:/work/cadre/node_modules/pkg/skip.glb",
    ]);
  });
});
