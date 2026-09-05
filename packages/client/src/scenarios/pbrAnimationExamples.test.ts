// @vitest-environment node

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { PBR_ANIMATION_EXAMPLES, pbrAnimationExampleFiles } from "./pbrAnimationExamples.js";

// Test with the exact Three loader shipped by the renderer, without adding Three to the host bundle.
const pluginRequire = createRequire(new URL("../../../../plugins/3d-previewer/package.json", import.meta.url));
const rendererRequire = createRequire(pluginRequire.resolve("pbr-render/package.json"));
let three: any;
let loader: any;
const files = pbrAnimationExampleFiles("/workspace");

beforeAll(async () => {
  three = await import(/* @vite-ignore */ pathToFileURL(rendererRequire.resolve("three")).href);
  const { GLTFLoader } = await import(/* @vite-ignore */ pathToFileURL(rendererRequire.resolve("three/addons/loaders/GLTFLoader.js")).href);
  loader = new GLTFLoader();
});

interface Document {
  buffers: { byteLength: number; uri?: string }[];
  bufferViews: { byteOffset: number; byteLength: number }[];
  accessors: { bufferView: number; componentType: number; count: number; type: string; min: number[]; max: number[] }[];
  animations: { samplers: { input: number; output: number }[]; channels: { sampler: number; target: { node: number; path: string } }[] }[];
  nodes: { children?: number[] }[];
  images?: unknown[];
}

function unpack(bytes: Uint8Array): { json: Document; binary: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  expect(view.getUint32(4, true)).toBe(2);
  expect(view.getUint32(8, true)).toBe(bytes.byteLength);
  expect(view.getUint32(16, true)).toBe(0x4e4f534a);
  const jsonLength = view.getUint32(12, true);
  const binOffset = 20 + jsonLength;
  expect(view.getUint32(binOffset + 4, true)).toBe(0x004e4942);
  expect(binOffset + 8 + view.getUint32(binOffset, true)).toBe(bytes.byteLength);
  return { json: JSON.parse(new TextDecoder().decode(bytes.subarray(20, binOffset))), binary: bytes.subarray(binOffset + 8) };
}

async function load(path: string): Promise<any> {
  const bytes = files[`/workspace/${path}`];
  return loader.parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), "");
}

function transforms(scene: any): Map<string, number[]> {
  scene.updateMatrixWorld(true);
  const result = new Map<string, number[]>();
  scene.traverse((node: any) => result.set(node.name, [...node.matrix.elements]));
  return result;
}

describe("the original PBR animation examples", () => {
  it("builds deterministic, small, self-contained GLBs with valid accessor bounds and animation references", () => {
    expect(Object.keys(files)).toEqual(PBR_ANIMATION_EXAMPLES.map(({ path }) => `/workspace/${path}`));
    expect(pbrAnimationExampleFiles("/workspace/")).toEqual(files);
    expect(Object.values(files).reduce((total, bytes) => total + bytes.byteLength, 0)).toBeLessThan(512 * 1024);
    for (const bytes of Object.values(files)) {
      const { json, binary } = unpack(bytes);
      expect(json.buffers).toEqual([{ byteLength: binary.byteLength }]);
      expect(json.images).toBeUndefined();
      for (const accessor of json.accessors) {
        const view = json.bufferViews[accessor.bufferView];
        const width = { SCALAR: 1, VEC3: 3, VEC4: 4 }[accessor.type]!;
        expect(view.byteOffset % 4).toBe(0);
        expect(view.byteOffset + view.byteLength).toBeLessThanOrEqual(binary.byteLength);
        const data = binary.buffer.slice(binary.byteOffset + view.byteOffset, binary.byteOffset + view.byteOffset + view.byteLength);
        const values = accessor.componentType === 5126 ? new Float32Array(data) : new Uint16Array(data);
        expect(values.length).toBe(accessor.count * width);
        for (let axis = 0; axis < width; axis += 1) {
          const components = Array.from(values).filter((_, index) => index % width === axis);
          expect(Math.min(...components)).toBeCloseTo(accessor.min[axis], 7);
          expect(Math.max(...components)).toBeCloseTo(accessor.max[axis], 7);
        }
      }
      for (const animation of json.animations) {
        for (const channel of animation.channels) {
          const sampler = animation.samplers[channel.sampler];
          expect(json.nodes[channel.target.node]).toBeDefined();
          expect(json.accessors[sampler.input].type).toBe("SCALAR");
          expect(json.accessors[sampler.input].count).toBe(json.accessors[sampler.output].count);
          expect(json.accessors[sampler.output].type).toBe(channel.target.path === "rotation" ? "VEC4" : "VEC3");
        }
      }
    }
  });

  it.each(PBR_ANIMATION_EXAMPLES)("loads $title through Three and animates every named clip", async (example) => {
    const model = await load(example.path);
    expect(model.animations.map((clip: any) => clip.name)).toEqual(example.clips);
    let meshCount = 0;
    model.scene.traverse((node: any) => {
      if (!node.isMesh) return;
      meshCount += 1;
      expect(node.material.isMeshStandardMaterial).toBe(true);
      expect(node.geometry.index.count).toBeGreaterThan(0);
      const positions = node.geometry.getAttribute("position");
      for (const index of node.geometry.index.array) expect(index).toBeLessThan(positions.count);
    });
    expect(meshCount).toBeGreaterThan(12);
    for (const clip of model.animations) {
      expect(clip.duration).toBeGreaterThanOrEqual(4);
      expect(clip.validate()).toBe(true);
      const mixer = new three.AnimationMixer(model.scene);
      mixer.clipAction(clip).play();
      mixer.update(0);
      const before = transforms(model.scene);
      mixer.update(clip.duration * 0.21);
      const after = transforms(model.scene);
      const animated = [...after].filter(([name, matrix]) => matrix.some((value, index) => Math.abs(value - before.get(name)![index]) > 0.005));
      expect(animated.length).toBeGreaterThanOrEqual(3);
      // A full loop returns to its first pose rather than jumping away from the display platform.
      mixer.setTime(clip.duration);
      for (const [name, matrix] of transforms(model.scene)) {
        matrix.forEach((value, index) => expect(value).toBeCloseTo(before.get(name)![index], 4));
      }
      for (const phase of [0, 0.125, 0.25, 0.5, 0.75, 0.875]) {
        mixer.setTime(clip.duration * phase);
        model.scene.updateMatrixWorld(true);
        const bounds = new three.Box3().setFromObject(model.scene, true);
        expect(bounds.min.y).toBeGreaterThanOrEqual(-0.001);
        expect(bounds.max.y).toBeLessThan(4.5);
        for (const axis of ["x", "z"]) {
          expect(bounds.min[axis]).toBeGreaterThan(-4.5);
          expect(bounds.max[axis]).toBeLessThan(4.5);
        }
      }
      mixer.stopAllAction();
      mixer.uncacheRoot(model.scene);
    }
  });
});
