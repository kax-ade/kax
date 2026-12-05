import { BLENDER_RELEASE } from "../plugins/blenderInstaller.js";
import { registerBlenderProgramPicker } from "../plugins/blenderProgramPicker.js";
import type { StaticEvidenceHostDeps } from "../plugins/imageEvidenceHost.js";
import { installFbxIntakeFixture } from "./fbxIntakeFixture.js";
import {modelPreviewBytes} from "../plugins/gameModelBridge.js";
import motionFixture from "./offlineMotionFixture.generated.json";
import { registerPluginBridgeMethod } from "../workbench/pluginBridge.js";
/**
 * A deterministic workspace of models for the cadre.3d-previewer scenarios.
 *
 * The viewer's frame is the product document: it asks the host for the workspace's models over the
 * bridge and draws them with three.js. A scenario that enabled the plugin and nothing else would
 * grant a frame whose sidebar says the workspace holds no models, which is a picture of the tab
 * existing and not of the viewer working. So this file installs the **real** method table
 * (`registerThreeDPreviewerBridge`) over the scenario's own in-memory filesystem, and puts three animated
 * gallery examples and two textured static models in it -- a GLB with its PNG embedded in the
 * binary chunk, and a `.gltf` with an external
 * `.bin` and an external `.png` -- plus two decoys under directories the scan must never enter. The
 * two texture routes are the two the frame has: an embedded image becomes a `blob:` the loader
 * mints, an external one a `data:` URL the frame builds from bridge bytes.
 *
 * The models are generated here rather than checked in: a cube is a few hundred bytes of arithmetic,
 * and generating it is what lets the `.gltf`/`.bin` pair and the GLB be provably the same geometry.
 */

import type { ViewerRendered } from "@cadre/3d-previewer-plugin/contract";
import { pluginWorkspace, type PluginWriteState } from "../plugins/hostInstall.js";
import { registerThreeDPreviewerBridge } from "../plugins/threeDPreviewerBridge.js";
import { workbenchFileSystem } from "../workbench/services.js";
import { MARKDOWN_DOCUMENT_PNG_B64 } from "./seed.js";
import { pbrAnimationExampleFiles } from "./pbrAnimationExamples.js";

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const FLOAT = 5126;
const USHORT = 5123;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

/** The relative paths the fixture puts under the workspace root. Exported so a spec asserts them by name. */
export const THREE_D_PREVIEWER_FIXTURE_GLB = "assets/models/crate.glb";
export const THREE_D_PREVIEWER_FIXTURE_GLTF = "assets/models/robot/robot.gltf";
export const THREE_D_PREVIEWER_FIXTURE_BIN = "assets/models/robot/robot.bin";
export const THREE_D_PREVIEWER_FIXTURE_PNG = "assets/models/robot/robot.png";
/** A model the scan must not list: under `node_modules`. */
export const THREE_D_PREVIEWER_FIXTURE_DECOY = "node_modules/pkg/skip.glb";

/** The 48x48 four-band PNG the markdown scenarios paint, as bytes: the fixture's one texture. */
export function fixturePng(): Uint8Array {
  return Uint8Array.from(atob(MARKDOWN_DOCUMENT_PNG_B64), (character) => character.charCodeAt(0));
}

interface CubeGeometry {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
  min: [number, number, number];
  max: [number, number, number];
}

/** A box of the given half-extents: 24 vertices (4 per face, so the normals are flat), 12 triangles. */
function cube(hx: number, hy: number, hz: number): CubeGeometry {
  // Each face as (normal, u, v) with u x v = normal, so the winding is counter-clockwise from outside.
  const faces: [number[], number[], number[]][] = [
    [[1, 0, 0], [0, 0, -1], [0, 1, 0]],
    [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, -1]],
    [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  const half = [hx, hy, hz];
  const positions = new Float32Array(6 * 4 * 3);
  const normals = new Float32Array(6 * 4 * 3);
  const uvs = new Float32Array(6 * 4 * 2);
  const indices = new Uint16Array(6 * 6);
  faces.forEach(([n, u, v], face) => {
    const corners: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    corners.forEach(([su, sv], corner) => {
      const vertex = face * 4 + corner;
      for (let axis = 0; axis < 3; axis += 1) {
        positions[vertex * 3 + axis] = (n[axis]! + su * u[axis]! + sv * v[axis]!) * half[axis]!;
        normals[vertex * 3 + axis] = n[axis]!;
      }
      uvs[vertex * 2] = (su + 1) / 2;
      uvs[vertex * 2 + 1] = (sv + 1) / 2;
    });
    const base = face * 4;
    indices.set([base, base + 1, base + 2, base, base + 2, base + 3], face * 6);
  });
  // Bounds as the float32 data will actually hold them: an accessor's min/max must match its values.
  const f = Math.fround;
  return { positions, normals, uvs, indices, min: [f(-hx), f(-hy), f(-hz)], max: [f(hx), f(hy), f(hz)] };
}

function pad4(length: number): number {
  return (4 - (length % 4)) % 4;
}

interface BufferView {
  buffer: 0;
  byteOffset: number;
  byteLength: number;
  target?: number;
}

/** The binary buffer: indices, positions, normals, uvs, then (for the GLB) the PNG, each 4-byte aligned. */
function packBuffer(geometry: CubeGeometry, image?: Uint8Array): { bin: Uint8Array; views: BufferView[] } {
  const parts: [Uint8Array, number | undefined][] = [
    [new Uint8Array(geometry.indices.buffer), ELEMENT_ARRAY_BUFFER],
    [new Uint8Array(geometry.positions.buffer), ARRAY_BUFFER],
    [new Uint8Array(geometry.normals.buffer), ARRAY_BUFFER],
    [new Uint8Array(geometry.uvs.buffer), ARRAY_BUFFER],
    ...(image === undefined ? [] : [[image, undefined] as [Uint8Array, undefined]]),
  ];
  const views: BufferView[] = [];
  let total = 0;
  for (const [part] of parts) total += part.byteLength + pad4(part.byteLength);
  const bin = new Uint8Array(total);
  let offset = 0;
  for (const [part, target] of parts) {
    bin.set(part, offset);
    views.push({ buffer: 0, byteOffset: offset, byteLength: part.byteLength, ...(target === undefined ? {} : { target }) });
    offset += part.byteLength + pad4(part.byteLength);
  }
  return { bin, views };
}

type ImageSource = { bufferView: number; mimeType: string } | { uri: string };

/** The glTF document for one textured cube; `bufferUri` names an external buffer, its absence the GLB's embedded one. */
function gltfDocument(
  name: string,
  geometry: CubeGeometry,
  color: [number, number, number],
  packed: ReturnType<typeof packBuffer>,
  image: ImageSource,
  bufferUri?: string,
): object {
  return {
    asset: { version: "2.0", generator: "cadre scenario fixture" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{ name, primitives: [{ attributes: { POSITION: 1, NORMAL: 2, TEXCOORD_0: 3 }, indices: 0, material: 0 }] }],
    materials: [{
      name: `${name} material`,
      pbrMetallicRoughness: { baseColorFactor: [...color, 1], baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.6 },
    }],
    textures: [{ source: 0 }],
    images: [image],
    buffers: [{ byteLength: packed.bin.byteLength, ...(bufferUri === undefined ? {} : { uri: bufferUri }) }],
    bufferViews: packed.views,
    accessors: [
      { bufferView: 0, componentType: USHORT, count: geometry.indices.length, type: "SCALAR" },
      { bufferView: 1, componentType: FLOAT, count: geometry.positions.length / 3, type: "VEC3", min: geometry.min, max: geometry.max },
      { bufferView: 2, componentType: FLOAT, count: geometry.normals.length / 3, type: "VEC3" },
      { bufferView: 3, componentType: FLOAT, count: geometry.uvs.length / 2, type: "VEC2" },
    ],
  };
}

/** A complete GLB with its PNG embedded: header, JSON chunk (space-padded), BIN chunk (zero-padded). */
export function buildCubeGlb(name = "crate", color: [number, number, number] = [0.85, 0.55, 0.25]): Uint8Array {
  const geometry = cube(0.5, 0.5, 0.5);
  const packed = packBuffer(geometry, fixturePng());
  const json = new TextEncoder().encode(JSON.stringify(gltfDocument(name, geometry, color, packed, { bufferView: 4, mimeType: "image/png" })));
  const jsonLength = json.byteLength + pad4(json.byteLength);
  const binLength = packed.bin.byteLength + pad4(packed.bin.byteLength);
  const total = 12 + 8 + jsonLength + 8 + binLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(json, 20);
  out.fill(0x20, 20 + json.byteLength, 20 + jsonLength);
  const binStart = 20 + jsonLength;
  view.setUint32(binStart, binLength, true);
  view.setUint32(binStart + 4, CHUNK_BIN, true);
  out.set(packed.bin, binStart + 8);
  return out;
}

function sceneFixtureGlb(): Uint8Array {
  const original = buildCubeGlb();
  const jsonSize = new DataView(original.buffer).getUint32(12,true);
  const document = JSON.parse(new TextDecoder().decode(original.slice(20,20+jsonSize)));
  document.nodes = ["KeyChest/Lid","TreeTrunk","TreeCanopy"].map((path,index)=>({mesh:0,name:"CadreNode_"+[...new TextEncoder().encode(path)].map(b=>b.toString(16).padStart(2,"0")).join(""),translation:[index*2,index===2?2:0,0]}));
  document.scenes = [{nodes:[0,1,2]}];
  const json = new TextEncoder().encode(JSON.stringify(document)); const padded = json.length + pad4(json.length);
  const binChunk = original.slice(20+jsonSize); const output = new Uint8Array(20+padded+binChunk.length);
  output.set(original.slice(0,20)); const view = new DataView(output.buffer); view.setUint32(8,output.length,true);view.setUint32(12,padded,true);
  output.set(json,20);output.fill(32,20+json.length,20+padded);output.set(binChunk,20+padded);return output;
}

/** The same kind of cube as a `.gltf` text document pointing at an external `.bin` and `.png`, plus both. */
export function buildCubeGltfSet(
  binName: string,
  imageName: string,
  name = "robot",
  color: [number, number, number] = [0.35, 0.55, 0.9],
): { gltf: string; bin: Uint8Array; image: Uint8Array } {
  const geometry = cube(0.4, 0.8, 0.3);
  const packed = packBuffer(geometry);
  return {
    gltf: JSON.stringify(gltfDocument(name, geometry, color, packed, { uri: imageName }, binName), null, 2),
    bin: packed.bin,
    image: fixturePng(),
  };
}

/**
 * The fixture's files as the `binary` map `memoryFileSystem` takes, keyed by absolute path under
 * `root`. The `.gltf` is text, but it travels as bytes: the viewer reads through `readFileBytes`,
 * and a fixture that let it read the document as a string would prove nothing about that path.
 */
export function threeDPreviewerFixtureFiles(root: string, modelActions = false): Record<string, Uint8Array> {
  const robot = buildCubeGltfSet("robot.bin", "robot.png");
  return {
    ...pbrAnimationExampleFiles(root),
    ...(modelActions ? {
      [`${root}/assets/imported/models/model-actions-fixture.glb`]: pbrAnimationExampleFiles(root)[`${root}/assets/examples/02-neon-bot.glb`]!,
      [`${root}/assets/imported/models/blender-fixture.glb`]: buildCubeGlb(),
      [`${root}/assets/models/humanoid.glb`]: Uint8Array.from(atob(motionFixture.targetBase64), c => c.charCodeAt(0)),
      [`${root}/assets/imported/models/${motionFixture.preview.sha256}.glb`]: Uint8Array.from(atob(motionFixture.preview.base64), c => c.charCodeAt(0)),
    } : {}),
    [`${root}/${THREE_D_PREVIEWER_FIXTURE_GLB}`]: buildCubeGlb(),
    [`${root}/${THREE_D_PREVIEWER_FIXTURE_GLTF}`]: new TextEncoder().encode(robot.gltf),
    [`${root}/${THREE_D_PREVIEWER_FIXTURE_BIN}`]: robot.bin,
    [`${root}/${THREE_D_PREVIEWER_FIXTURE_PNG}`]: robot.image,
    [`${root}/${THREE_D_PREVIEWER_FIXTURE_DECOY}`]: buildCubeGlb("skip"),
    [`${root}/.git/objects/skip.glb`]: buildCubeGlb("skip"),
    [`${root}/.cadre/scene-assets/fixture.glb`]: sceneFixtureGlb(),
  };
}

/** What a scenario or spec may read about what the frame did: every `pbr.rendered` report, in order. */
export interface ThreeDPreviewerFixtureHandle {
  readonly rendered: readonly ViewerRendered[];
  readonly modelCalls: readonly {method: string; params: unknown}[];
}

declare global {
  interface Window {
    /** Published by {@link installThreeDPreviewerFixture}; absent in every scenario that does not. */
    __cadreThreeDPreviewerFixture?: ThreeDPreviewerFixtureHandle;
  }
}

let installed: (() => void) | undefined;

/**
 * Register the viewer's real method table over the scenario's store and filesystem seam, and
 * publish the handle.
 *
 * Idempotent for one page, like the studio's fixture: a re-render must not stack two registrations.
 * The filesystem is the one `installMemoryFileSystem` installed, read through `workbenchFileSystem`
 * on every call -- exactly the seam the production host reads through.
 */
export function installThreeDPreviewerFixture(
  store: { getState(): PluginWriteState },
  { modelActions = false, fbxIntake = false, evidence }: { modelActions?: boolean; fbxIntake?: boolean; evidence?: StaticEvidenceHostDeps } = {},
): () => void {
  if (installed !== undefined) return installed;
  const rendered: ViewerRendered[] = [];
  const modelCalls: {method: string; params: unknown}[] = [];
  const unregister = registerThreeDPreviewerBridge({
    evidence,
    workspaceFor: (machineId, sessionId, workspacePath, contextId) => pluginWorkspace(store.getState(), { machineId, sessionId, workspacePath, contextId }),
    fileSystemFor: workbenchFileSystem,
    onRendered: (_identity, report) => { rendered.push(report); },
  });
  const sceneGroups: {name:string; nodes:string[]; fingerprint:string; category?:string}[] = [];
  const sceneDisposers: (()=>void)[] = [];
  const sceneNodes = [
    {path:"KeyChest",name:"KeyChest",type:"StaticBody3D",meshes:1,visible:true,materials:[]},
    {path:"KeyChest/Lid",name:"Lid",type:"MeshInstance3D",meshes:1,visible:true,materials:["wood"]},
    {path:"TreeTrunk",name:"TreeTrunk",type:"MeshInstance3D",meshes:1,visible:true,materials:["bark"]},
    {path:"TreeCanopy",name:"TreeCanopy",type:"MeshInstance3D",meshes:1,visible:true,materials:["leaves"]},
  ];
  const sceneMethod = (method:string, handler:(params:unknown)=>unknown) => sceneDisposers.push(registerPluginBridgeMethod("cadre.3d-previewer","cadre.3d-previewer.editor",method,{handler}));
  if (modelActions) {
    let history: {id:string;status:string;thing:string;before:string;after:string}[] = [];
    const retainedBlender = { id:"22222222-2222-4222-8222-222222222222", status:"ready", gameId:"fixture-game", sourcePath:THREE_D_PREVIEWER_FIXTURE_GLB, sourceVersion:"fixture-model", size:buildCubeGlb().byteLength, sha256:"b".repeat(64), createdAt:1794182400, expiresAt:1794787200, options:{operation:"repair"}, report:{before:{triangles:12,height:1},after:{triangles:12,height:1}} };
    let blenderReceipts = [retainedBlender, {...retainedBlender,id:"33333333-3333-4333-8333-333333333333",status:"interrupted"}, {...retainedBlender,id:"44444444-4444-4444-8444-444444444444",status:"import-uncertain"}];
    let editorOpened=false;
    let programChoice: {executable:string;version:string;available:boolean;source:string}|null=null;
    let programRevision:string|null=null;
    const programDiscovery=()=>({selected:programChoice,revision:programRevision,candidates:[{executable:"/Applications/Blender 4.5.app/Contents/MacOS/Blender",source:"system"}]});
    const savedEditor={id:"66666666-6666-4666-8666-666666666666",gameId:"fixture-game",thing:"hero",sourcePath:THREE_D_PREVIEWER_FIXTURE_GLB,sourceVersion:"fixture-model",savedVersion:"c".repeat(64),savedAt:1794192000,watchUntil:1794235200,revision:1,available:true};
    // Deliberate dialog double. Exercises the real host custody handler without a physical dialog.
    let pickerCount = 0;
    sceneDisposers.push(registerBlenderProgramPicker({ isLocal: () => true, subscribe: () => () => {}, native: {
      supported: () => true,
      async pick() {
        pickerCount++;
        if (pickerCount === 2) return null;
        if (pickerCount > 2) throw new Error("Scenario native dialog unavailable");
        return "/Applications/Blender Picked.app/Contents/MacOS/Blender";
      },
    } }));
    // Explicit installer double: no network, mounts, application or daemon state is touched.
    let installRevision: string | null = null, installed = false, installBusy = false;
    let installPhase = "starting";
    let settleInstallation: ((value: unknown) => void) | undefined;
    const installMode = new URLSearchParams(window.location.search).get("blenderInstall");
    const privateProgram = "/private/cadre/blender-toolchains/release-fixture/Blender.app/Contents/MacOS/Blender";
    sceneDisposers.push(registerPluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", "blender.program.installation", {
      requiresWrite: true, handler: () => ({ ok: true, value: { supported: installMode !== "unsupported", revision: installRevision,
        busy: installBusy, interrupted: installMode === "interrupted", retainedCount: installed ? 1 : 0,
        installed: installed ? { executable: privateProgram } : null, progress: installBusy ? { phase: installPhase, bytes: 128 * 1048576, total: 346264899 } : null } }),
    }));
    sceneDisposers.push(registerPluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", "blender.program.install", {
      requiresWrite: true, effect: "gesture",
      prepare(raw) { const value = raw as { expectedInstall?: unknown }; if (!value || Object.keys(value).length !== 1 || value.expectedInstall !== installRevision) throw new Error("Refresh the scenario installation."); return { expectedInstall: value.expectedInstall, release: BLENDER_RELEASE }; },
      handler() {
        if (installBusy || installMode === "unsupported" || installMode === "interrupted") throw new Error("Scenario installer unavailable");
        installBusy = true; installPhase = "downloading"; installRevision = "c".repeat(64);
        return new Promise(resolve => {
          const timer = setTimeout(() => {
            settleInstallation = undefined; installBusy = false;
            if (installMode === "fail") { resolve({ ok: false, error: { message: "Scenario digest mismatch; nothing was mounted or published." } }); return; }
            installed = true; installRevision = "d".repeat(64);
            resolve({ ok: true, value: { executable: privateProgram, version: BLENDER_RELEASE.version, sha256: BLENDER_RELEASE.sha256, remembered: false } });
          }, 1800);
          settleInstallation = value => { clearTimeout(timer); installBusy = false; settleInstallation = undefined; resolve(value); };
        });
      },
    }));
    sceneDisposers.push(registerPluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", "host.cancelBlenderInstall", {
      handler() { settleInstallation?.({ ok: false, error: { message: "Scenario installation cancelled; owned-mount cleanup complete." } }); return { ok: true, value: { cancelled: true } }; },
    }));
    sceneDisposers.push(() => settleInstallation?.({ ok: false, error: { message: "Scenario closed" } }));
    // Deliberate frontend double: real native Blender output and save custody are checked separately.
    for (const method of ["blender.program.discover","blender.program.select","blender.program.reset","blender.editor.open","blender.editor.history","blender.editor.export","blender.editor.forget","blender.editor.storage","blender.editor.forgetStored","blender.putBack","blender.probe", "blender.run", "blender.import", "blender.discard", "blender.cancel", "blender.history", "blender.restore", "blender.forget", "blender.storage", "blender.forgetStored"]) sceneDisposers.push(registerPluginBridgeMethod("cadre.3d-previewer", "cadre.3d-previewer.editor", method, {
      requiresWrite:true, effect:["blender.program.select","blender.program.reset","blender.editor.open","blender.editor.export","blender.editor.forget","blender.editor.forgetStored","blender.putBack","blender.probe","blender.run","blender.import","blender.restore","blender.forget","blender.forgetStored"].includes(method)?"confirm":"read",
      handler(raw) {
        if(method==="blender.program.discover")return {ok:true,value:programDiscovery()};
        if(method==="blender.program.select"||method==="blender.program.reset"){
          const input=raw as {executable?:string;expectedChoice: string|null};if(input.expectedChoice!==programRevision)throw new Error("Remembered choice changed. Find Blender again.");
          if(method==="blender.program.select"){if(!input.executable?.startsWith("/Applications/Blender"))throw new Error("Scenario probe failed; previous choice was kept.");programChoice={executable:input.executable,version:"Blender 4.5.3",available:true,source:"remembered"};}else programChoice=null;
          programRevision=(programRevision==="a".repeat(64)?"b":"a").repeat(64);return {ok:true,value:programDiscovery()};
        }
        if(method==="blender.editor.history")return {ok:true,value:{editors:editorOpened?[savedEditor]:[]}};
        if(method==="blender.editor.storage")return {ok:true,value:{editors:editorOpened?[{id:savedEditor.id,status:"retained-unverified"}]:[],limit:16}};
        if(method==="blender.editor.open"){editorOpened=true;return {ok:true,value:savedEditor};}
        if(method==="blender.editor.forget"||method==="blender.editor.forgetStored"){editorOpened=false;return {ok:true,value:{forgotten:true}};}
        if(method==="blender.editor.export")return {ok:true,value:{id:"77777777-7777-4777-8777-777777777777",gameId:"fixture-game",sourceVersion:"fixture-model",size:buildCubeGlb().byteLength,sha256:"d".repeat(64),report:{editor:savedEditor,vertices:24,triangles:12,operation:"export"}}};
        if(method==="blender.putBack"){history=[{id:"blender-edit-fixture",status:"applied",thing:"hero",before:THREE_D_PREVIEWER_FIXTURE_GLB,after:"assets/imported/models/blender-fixture.glb"}];return {ok:true,value:{path:"assets/imported/models/blender-fixture.glb",bound:true}};}
        if (method === "blender.storage") return {ok:true,value:{totalReceipts:64,receipts:[{id:"55555555-5555-4555-8555-555555555555",createdAt:1794182400,status:"retained-unverified"}]}};
        if (method === "blender.forgetStored") return {ok:true,value:{forgotten:true}};
        if (method === "blender.history") return {ok:true,value:{receipts:blenderReceipts}};
        if (method === "blender.restore") { const input=raw as {id:string;reconcileUncertain?:boolean}; const row=blenderReceipts.find(r=>r.id===input.id); if(!row || !["ready","import-uncertain"].includes(row.status) || (row.status==="import-uncertain" && !input.reconcileUncertain)) throw new Error("Explicit restore/reconciliation required.");return {ok:true,value:{...row,status:"ready"}}; }
        if (method === "blender.forget") {blenderReceipts=blenderReceipts.filter(r=>r.id!==(raw as {id:string}).id);return {ok:true,value:{forgotten:true}};}
        if (method === "blender.probe") return {ok:true,value:{version:"Blender 4.5.3 LTS (scenario double)"}};
        if (method === "blender.run") {
          const input = raw as { path?: string; operation?: string };
          if (input.path !== THREE_D_PREVIEWER_FIXTURE_GLB || input.operation !== "repair") throw new Error("This explicit Blender scenario double only repairs the static crate fixture.");
          return {ok:true,value:{id:"11111111-1111-4111-8111-111111111111",size:buildCubeGlb().byteLength,sourceVersion:"fixture-model",report:{before:{triangles:12,height:1},after:{triangles:12,height:1},clipsBefore:[],clipsAfter:[]}}};
        }
        if (method === "blender.import") return {ok:true,value:{path:"assets/imported/models/blender-fixture.glb",version:"fixture-blender-result"}};
        return {ok:true,value:{discarded:true}};
      },
    }));

    const resultPath = "assets/imported/models/model-actions-fixture.glb";
    for (const method of ["model.read","model.library","model.preview","model.apply","model.replace","model.rollback"]) sceneDisposers.push(registerPluginBridgeMethod("cadre.3d-previewer","cadre.3d-previewer.editor",method,{
      requiresWrite:["model.apply","model.replace","model.rollback"].includes(method),effect:["model.apply","model.replace","model.rollback"].includes(method)?"confirm":"read",
      handler(raw) {
        const input = raw as {path:string;source?:string;query?:string;offset?:number;actions?:string[];mode?:string};
        modelCalls.push({method,params:raw});
        // Explicit frontend host double. Every rendered byte below comes from reproducible real
        // service IPC; this scenario does not stand in for native custody/permission assertions.
        const humanoidPath = "assets/models/humanoid.glb", retained = `assets/imported/models/${motionFixture.preview.sha256}.glb`;
        if ([humanoidPath,retained].includes(input.path)) {
          if (method === "model.library") {
            if ((input.query ?? "").toLowerCase() !== "sword" || input.offset) throw new Error("This fixed scenario supports sword search, first page only.");
            return {ok:true,value:{...motionFixture.library,targetVersion:input.path===retained?motionFixture.preview.sha256:motionFixture.info.version}};
          }
          if (method === "model.preview" || method === "model.apply") {
            if (method === "model.preview" && input.mode === "library" && JSON.stringify(input.actions) === JSON.stringify(["ual1-sword-attack"])) return modelPreviewBytes({ok:true,value:motionFixture.singlePreview});
            if (input.mode !== "library" || JSON.stringify(input.actions) !== JSON.stringify(["ual1-sword-attack","ual2-sword-aerial-combo-loop"])) throw new Error("Select Sword Attack and Sword Aerial Combo Loop for this fixed real-service byte fixture.");
            if (method === "model.preview") return modelPreviewBytes({ok:true,value:motionFixture.preview});
            history=[{id:"motion-fixture-receipt",status:"applied",thing:"humanoid",before:humanoidPath,after:retained}];return {ok:true,value:{path:retained}};
          }
          return {ok:true,value:{...motionFixture.info,path:input.path,version:input.path===retained?motionFixture.preview.sha256:motionFixture.info.version,
            clips:input.path===retained?motionFixture.preview.clips:[],things:[{id:"humanoid",name:"Mannequin",file:input.path,final:false}],history}};
        }
        if (["model.library","model.preview"].includes(method)) throw new Error("Select the humanoid fixture to exercise offline actions.");
        if (method === "model.apply") { history=[{id:"model-fixture-receipt",status:"applied",thing:"hero",before:input.path,after:resultPath}]; return {ok:true,value:{path:resultPath}}; }
        if (method === "model.replace") { const replace = raw as {source?:string;expectedSourceVersion?:string;thing?:string}; history=[{id:"model-replace-fixture",status:"applied",thing:replace.thing ?? "hero",before:input.path,after:replace.source ?? resultPath}]; return {ok:true,value:{id:"model-replace-fixture",path:replace.source ?? resultPath,version:replace.expectedSourceVersion ?? "fixture-blender-result",status:"applied"}}; }
        if (method === "model.rollback") { const path=history[0]!.before; history=[{...history[0]!,status:"rolled-back"}]; return {ok:true,value:{path}}; }
        return {ok:true,value:{gameId:"fixture-game",path:input.path,version:"fixture-model",bones:[THREE_D_PREVIEWER_FIXTURE_GLB,"assets/imported/models/blender-fixture.glb"].includes(input.path) ? [] : [{index:0,name:"Hips"},{index:1,name:"Hand"}],clips:[],thingsVersion:"fixture-things",things:[{id:"hero",name:"Hero",file:input.path,final:false}],history,
          ...(input.source?{source:{path:input.source,version:"fixture-source",bones:[{index:0,name:"Hips"},{index:1,name:"Hand"}],clips:[{index:0,name:"Wave Hello",channels:1}]},suggestedMapping:{0:0,1:1}}:{})}};
      },
    }));
  }
  sceneMethod("scene.list",()=>({ok:true,value:{scenes:[{projectId:".",path:"res://scenes/garden.tscn",name:"garden.tscn",isMain:true}],truncated:false}}));
  sceneMethod("scene.preview",()=>({ok:true,value:{file:".cadre/scene-assets/fixture.glb",fingerprint:"fixture-v1",nodes:sceneNodes,total:4,next:null,warnings:[],groups:sceneGroups,scripts:[]}}));
  sceneMethod("scene.cancel",()=>({ok:true,value:{cancelled:true}}));
  sceneMethod("scene.capabilities",()=>({canWrite:true}));
  sceneMethod("scene.group.save",(raw)=>{const p=raw as {name:string; nodes:string[]; fingerprint:string; category?:string};sceneGroups.push({name:p.name,nodes:p.nodes,fingerprint:p.fingerprint,category:p.category});return {ok:true,value:{groups:sceneGroups}};});
  sceneMethod("scene.improve",()=>({sent:true}));
  if (fbxIntake) sceneDisposers.push(installFbxIntakeFixture(modelCalls));
  window.__cadreThreeDPreviewerFixture = Object.freeze({
    get modelCalls() { return [...modelCalls]; },
    get rendered(): readonly ViewerRendered[] {
      return [...rendered];
    },
  });
  installed = () => {
    unregister();
    for (const dispose of sceneDisposers) dispose();
    if (window.__cadreThreeDPreviewerFixture !== undefined) delete window.__cadreThreeDPreviewerFixture;
    installed = undefined;
  };
  return installed;
}
