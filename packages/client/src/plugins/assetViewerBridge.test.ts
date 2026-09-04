/**
 * The host side of Asset Viewer 3D, driven through the real `PluginBridgeSession` so what is checked
 * is what a frame's message becomes: a bounded scan of the workspace, one model's bytes as a
 * transferred buffer, a model's own resources and no others, and a refusal -- readable or generic,
 * as the contract says -- for everything the frame must not have.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LIST_JSON_BUDGET_BYTES,
  LIST_MAX_FILES,
  MAX_MODEL_BYTES,
  VIEWER_LIST,
  VIEWER_READ,
  VIEWER_READ_RESOURCE,
  VIEWER_RENDERED,
  VIEWER_THEME,
  collectGltfExternalUris,
  gltfJsonOf,
  isGlb,
  isModelPath,
  isSkippedDirectory,
  requiredUnsupportedExtensions,
  resolveGltfSibling,
  type ViewerList,
  type ViewerRefusal,
  type ViewerRendered,
} from "@cadre/asset-viewer-3d-plugin/contract";
import type { DirEntry, FileSystem } from "../fs/types.js";
import {
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  PLUGIN_BRIDGE_MAX_BLOB_BYTES,
  PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES,
  PluginBridgeSession,
  resetPluginBridgeMethods,
  type PluginBridgeCallError,
  type PluginBridgeCallRequest,
  type PluginBridgeCallResult,
  type PluginBridgeIdentity,
} from "../workbench/pluginBridge.js";
import { fenceViewerPath, fitListToBudget, registerAssetViewerBridge, scanModelFiles, viewerStrings } from "./assetViewerBridge.js";

const IDENTITY = {
  pluginId: "asset-viewer-3d",
  contributionId: "asset-viewer-3d.editor",
  instanceId: "instance-1",
  machineId: "m-1",
  sessionId: "s-1",
};
const ROOT = "C:/work/cadre";

let nonce = 0;
function request(method: string, params?: unknown): PluginBridgeCallRequest {
  return { type: "cadre-plugin-bridge.call", nonce: `n-${++nonce}`, ts: Date.now(), ...IDENTITY, method, ...(params === undefined ? {} : { params }) };
}

/** A byte-keyed filesystem: directories are implied by prefixes, as the scenario fixture has it. */
function bytesFileSystem(files: Record<string, Uint8Array>, sizes: Record<string, number> = {}): FileSystem & { reads: string[] } {
  const reads: string[] = [];
  const unsupported = async (): Promise<never> => { throw new Error("not in this fixture"); };
  return {
    reads,
    async readDir(dir) {
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const children = new Map<string, DirEntry>();
      for (const path of Object.keys(files)) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        const slash = rest.indexOf("/");
        const name = slash === -1 ? rest : rest.slice(0, slash);
        children.set(name, { name, path: prefix + name, isDir: slash !== -1, ...(slash === -1 ? { size: files[path]!.byteLength } : {}) });
      }
      if (children.size === 0) throw new Error(`ENOENT: ${dir}`);
      return [...children.values()];
    },
    readFile: unsupported,
    async readFileBytes(path) {
      reads.push(path);
      const found = files[path];
      if (!found) throw new Error(`ENOENT: ${path}`);
      return found;
    },
    writeFile: unsupported,
    async stat(path) {
      const found = files[path];
      if (found) return { size: sizes[path] ?? found.byteLength, isDir: false };
      const prefix = `${path}/`;
      if (Object.keys(files).some((key) => key.startsWith(prefix))) return { size: 0, isDir: true };
      throw new Error(`ENOENT: ${path}`);
    },
    mkdir: unsupported,
    delete: unsupported,
    rename: unsupported,
  };
}

interface SessionOptions {
  root?: string | undefined;
  dark?: boolean;
  onRendered?(identity: PluginBridgeIdentity, report: ViewerRendered): void;
}

function viewerSession(fs: FileSystem | undefined, options: SessionOptions = {}): PluginBridgeSession {
  const root = "root" in options ? options.root : ROOT;
  registerAssetViewerBridge({
    workspaceFor: (machineId, sessionId) => (machineId === IDENTITY.machineId && sessionId === IDENTITY.sessionId ? root : undefined),
    fileSystemFor: (machineId) => (machineId === IDENTITY.machineId ? fs : undefined),
    isDark: () => options.dark === true,
    ...(options.onRendered === undefined ? {} : { onRendered: options.onRendered }),
  });
  return new PluginBridgeSession(IDENTITY, () => true);
}

const bytes = (...values: number[]) => new Uint8Array(values);
/** A `.gltf` document naming one external buffer and any number of external images. */
// Copied into this realm: under jsdom, `TextEncoder`'s array is another realm's `Uint8Array`, and the
// bridge's own `instanceof` check would then post it as JSON rather than as bytes.
const gltfBytes = (bufferUri: string, ...imageUris: string[]) =>
  new Uint8Array(new TextEncoder().encode(JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ uri: bufferUri, byteLength: 4 }],
    images: imageUris.map((uri) => ({ uri })),
  })));

afterEach(() => {
  resetPluginBridgeMethods();
});

describe("scanModelFiles", () => {
  it("lists .glb and .gltf files case-insensitively, sorted, and nothing else", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/assets/models/crate.glb`]: bytes(1),
      [`${ROOT}/assets/models/robot/robot.gltf`]: bytes(2),
      [`${ROOT}/assets/models/robot/robot.bin`]: bytes(3),
      [`${ROOT}/art/Hero.GLB`]: bytes(4),
      [`${ROOT}/art/legacy.obj`]: bytes(5),
      [`${ROOT}/art/legacy.fbx`]: bytes(6),
      [`${ROOT}/README.md`]: bytes(7),
    });
    const { files, truncated } = await scanModelFiles(fs, ROOT);
    expect(truncated).toBe(false);
    expect(files).toEqual([
      { relative: "art/Hero.GLB", kind: "glb", size: 1 },
      { relative: "assets/models/crate.glb", kind: "glb", size: 1 },
      { relative: "assets/models/robot/robot.gltf", kind: "gltf", size: 1 },
    ]);
  });

  it("never enters node_modules, .git, target, dist, build, .cadre (in any case) or any dot-directory", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/node_modules/pkg/skip.glb`]: bytes(1),
      [`${ROOT}/NODE_MODULES/pkg/skip.glb`]: bytes(1),
      [`${ROOT}/.git/objects/skip.glb`]: bytes(1),
      [`${ROOT}/target/debug/skip.glb`]: bytes(1),
      [`${ROOT}/Dist/skip.glb`]: bytes(1),
      [`${ROOT}/build/skip.glb`]: bytes(1),
      [`${ROOT}/.cadre/asset-studio/skip.glb`]: bytes(1),
      [`${ROOT}/.hidden/skip.glb`]: bytes(1),
      [`${ROOT}/keep/keep.glb`]: bytes(1),
    });
    const { files } = await scanModelFiles(fs, ROOT);
    expect(files.map((file) => file.relative)).toEqual(["keep/keep.glb"]);
    expect(isSkippedDirectory("Target")).toBe(true);
    expect(isSkippedDirectory("targets")).toBe(false);
  });

  it("stops at the depth ceiling, says so, and skips a directory it cannot list without emptying the sidebar", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/a/b/c/d/e/deep.glb`]: bytes(1),
      [`${ROOT}/a/b/c/d/e/f/deeper.glb`]: bytes(1),
      [`${ROOT}/ok.glb`]: bytes(1),
    });
    const readDir = fs.readDir.bind(fs);
    fs.readDir = async (dir) => {
      if (dir === `${ROOT}/a/b`) throw new Error("EACCES");
      return await readDir(dir);
    };
    const skipped = await scanModelFiles(fs, ROOT);
    expect(skipped.files.map((file) => file.relative)).toEqual(["ok.glb"]);
    expect(skipped.truncated).toBe(true);
    fs.readDir = readDir;
    const deep = await scanModelFiles(fs, ROOT);
    expect(deep.files.map((file) => file.relative)).toEqual(["a/b/c/d/e/deep.glb", "ok.glb"]);
    // `f` sits past the depth ceiling: left out, and the answer says something was.
    expect(deep.truncated).toBe(true);
    const shallow = await scanModelFiles(bytesFileSystem({ [`${ROOT}/a/x.glb`]: bytes(1) }), ROOT);
    expect(shallow.truncated).toBe(false);
  });

  it("reports a scan that hit the entry ceiling or the list ceiling as truncated", async () => {
    const many: Record<string, Uint8Array> = {};
    for (let i = 0; i < LIST_MAX_FILES + 5; i += 1) many[`${ROOT}/m/${String(i).padStart(4, "0")}.glb`] = bytes(1);
    const fs = bytesFileSystem(many);
    const capped = await scanModelFiles(fs, ROOT);
    expect(capped.truncated).toBe(true);
    expect(capped.files).toHaveLength(LIST_MAX_FILES);
    const entries = await scanModelFiles(fs, ROOT, { maxDepth: 6, maxEntries: 3 });
    expect(entries.truncated).toBe(true);
    expect(entries.files.length).toBeLessThanOrEqual(3);
  });

  it("throws for a root that cannot be listed rather than reporting an empty workspace", async () => {
    await expect(scanModelFiles(bytesFileSystem({}), ROOT)).rejects.toThrow(/could not be listed/);
  });
});

describe("fitListToBudget", () => {
  it("trims a heavy list under the bridge's JSON ceiling and says it did", () => {
    const files = Array.from({ length: LIST_MAX_FILES }, (_, i) => ({
      relative: `assets/${"very-long-directory-name/".repeat(8)}model-${i}.glb`,
      kind: "glb" as const,
      size: 1234567,
    }));
    const heavy: ViewerList = { files, truncated: false, dark: false, strings: viewerStrings() };
    expect(new TextEncoder().encode(JSON.stringify(heavy)).byteLength).toBeGreaterThan(LIST_JSON_BUDGET_BYTES);
    const fitted = fitListToBudget(heavy);
    expect(fitted.truncated).toBe(true);
    expect(fitted.files.length).toBeGreaterThan(0);
    expect(fitted.files.length).toBeLessThan(files.length);
    const weight = new TextEncoder().encode(JSON.stringify(fitted)).byteLength;
    expect(weight).toBeLessThanOrEqual(LIST_JSON_BUDGET_BYTES);
    expect(LIST_JSON_BUDGET_BYTES).toBeLessThan(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES);
    // A light list is left exactly as it was.
    const light: ViewerList = { ...heavy, files: files.slice(0, 3) };
    expect(fitListToBudget(light)).toEqual(light);
  });
});

describe("fenceViewerPath", () => {
  it("joins a relative path onto the root and normalises it", () => {
    expect(fenceViewerPath(ROOT, "assets/models/crate.glb")).toBe(`${ROOT}/assets/models/crate.glb`);
    expect(fenceViewerPath(ROOT, "assets\\models\\..\\crate.glb")).toBe(`${ROOT}/assets/crate.glb`);
    // An absolute-looking path is still relative to the root, never a way out of it.
    expect(fenceViewerPath(ROOT, "/etc/passwd.glb")).toBe(`${ROOT}/etc/passwd.glb`);
  });

  it("refuses a path that climbs out, names a drive, is the root itself, or is not a string", () => {
    for (const bad of ["../secret.glb", "a/../../secret.glb", "..\\..\\secret.glb", "D:/other/x.glb", "c:\\x.glb", ".", "", "   ", 42, null, undefined, { path: "x" }]) {
      expect(() => fenceViewerPath(ROOT, bad), String(bad)).toThrow();
    }
  });
});

describe("viewer.list", () => {
  it("answers the scan with the host's theme and catalogue", async () => {
    const session = viewerSession(bytesFileSystem({ [`${ROOT}/assets/crate.glb`]: bytes(1, 2, 3) }), { dark: true });
    const response = (await session.handle(request(VIEWER_LIST))) as PluginBridgeCallResult;
    expect(response.type).toBe("cadre-plugin-bridge.result");
    const list = response.result as ViewerList;
    expect(list.files).toEqual([{ relative: "assets/crate.glb", kind: "glb", size: 3 }]);
    expect(list.truncated).toBe(false);
    expect(list.dark).toBe(true);
    expect(list.strings.refresh).toBe("Refresh");
    expect(list.strings.noWebgl.length).toBeGreaterThan(0);
  });

  it("is a readable refusal, not a generic one, when the session has no live workspace or the root will not list", async () => {
    const gone = viewerSession(bytesFileSystem({}), { root: undefined });
    const noWorkspace = (await gone.handle(request(VIEWER_LIST))) as PluginBridgeCallResult;
    expect(noWorkspace.type).toBe("cadre-plugin-bridge.result");
    expect((noWorkspace.result as ViewerRefusal).error).toMatch(/workspace/);
    resetPluginBridgeMethods();
    const unlistable = viewerSession(bytesFileSystem({}));
    const unreadable = (await unlistable.handle(request(VIEWER_LIST))) as PluginBridgeCallResult;
    expect((unreadable.result as ViewerRefusal).error).toMatch(/could not be listed/);
  });
});

describe("viewer.read", () => {
  it("hands the frame a model's bytes as a transferred buffer, with the relative path echoed", async () => {
    const fs = bytesFileSystem({ [`${ROOT}/assets/crate.glb`]: bytes(9, 8, 7, 6) });
    const session = viewerSession(fs);
    const response = (await session.handle(request(VIEWER_READ, { path: "assets/crate.glb" }))) as PluginBridgeCallResult;
    expect(response.type).toBe("cadre-plugin-bridge.result");
    const payload = response.result as { bytes: ArrayBuffer; path: string; size: number };
    expect(payload.bytes).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(payload.bytes)]).toEqual([9, 8, 7, 6]);
    expect(payload.path).toBe("assets/crate.glb");
    expect(payload.size).toBe(4);
    expect(response.transfer).toEqual([payload.bytes]);
    expect(fs.reads).toEqual([`${ROOT}/assets/crate.glb`]);
  });

  it("reads models only: a resource, a text file or a directory is the bridge's generic refusal", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/m/robot.bin`]: bytes(1),
      [`${ROOT}/m/skin.png`]: bytes(2),
      [`${ROOT}/m/notes.txt`]: bytes(3),
      [`${ROOT}/.env`]: bytes(4),
    });
    const session = viewerSession(fs);
    for (const refused of ["m/robot.bin", "m/skin.png", "m/notes.txt", ".env", "m"]) {
      const response = (await session.handle(request(VIEWER_READ, { path: refused }))) as PluginBridgeCallError;
      expect(response.type, refused).toBe("cadre-plugin-bridge.error");
      expect(response.message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(fs.reads).toEqual([]);
  });

  it("refuses a path outside the workspace with the bridge's generic failure, reading nothing", async () => {
    const fs = bytesFileSystem({ [`${ROOT}/assets/crate.glb`]: bytes(1) });
    const session = viewerSession(fs);
    for (const bad of ["../crate.glb", "D:/crate.glb", 7, undefined]) {
      const response = (await session.handle(request(VIEWER_READ, bad === undefined ? {} : { path: bad }))) as PluginBridgeCallError;
      expect(response.type, String(bad)).toBe("cadre-plugin-bridge.error");
      expect(response.message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(fs.reads).toEqual([]);
  });

  it("refuses a file over the bridge's ceiling after a stat, before its bytes are pulled", async () => {
    const path = `${ROOT}/assets/huge.glb`;
    const fs = bytesFileSystem({ [path]: bytes(1) }, { [path]: MAX_MODEL_BYTES + 1 });
    const readSpy = vi.spyOn(fs, "readFileBytes");
    const session = viewerSession(fs);
    const response = (await session.handle(request(VIEWER_READ, { path: "assets/huge.glb" }))) as PluginBridgeCallResult;
    expect(response.type).toBe("cadre-plugin-bridge.result");
    expect((response.result as ViewerRefusal).error).toMatch(/32 MiB/);
    expect(readSpy).not.toHaveBeenCalled();
    // The contract's ceiling is the bridge's, so a file that passes here is one the bridge will post.
    expect(MAX_MODEL_BYTES).toBe(PLUGIN_BRIDGE_MAX_BLOB_BYTES);
  });

  it("is refused for a machine the page has no filesystem for", async () => {
    const session = viewerSession(undefined);
    const response = (await session.handle(request(VIEWER_READ, { path: "assets/crate.glb" }))) as PluginBridgeCallResult;
    expect((response.result as ViewerRefusal).error).toMatch(/workspace/);
  });
});

describe("viewer.readResource", () => {
  const files = () => ({
    [`${ROOT}/m/robot.gltf`]: gltfBytes("robot.bin", "tex/skin%20a.png"),
    [`${ROOT}/m/robot.bin`]: bytes(1, 2, 3, 4),
    [`${ROOT}/m/tex/skin a.png`]: bytes(5, 6),
    [`${ROOT}/m/stray.png`]: bytes(7),
    [`${ROOT}/m/robot.env`]: bytes(8),
    [`${ROOT}/secret.png`]: bytes(9),
  });

  it("hands over a resource the model names, by the uri as the model writes it", async () => {
    const fs = bytesFileSystem(files());
    const session = viewerSession(fs);
    await session.handle(request(VIEWER_READ, { path: "m/robot.gltf" }));
    const bin = (await session.handle(request(VIEWER_READ_RESOURCE, { model: "m/robot.gltf", uri: "robot.bin" }))) as PluginBridgeCallResult;
    expect(bin.type).toBe("cadre-plugin-bridge.result");
    const payload = bin.result as { bytes: ArrayBuffer; path: string };
    expect([...new Uint8Array(payload.bytes)]).toEqual([1, 2, 3, 4]);
    expect(payload.path).toBe("m/robot.bin");
    const png = (await session.handle(request(VIEWER_READ_RESOURCE, { model: "m/robot.gltf", uri: "tex/skin%20a.png" }))) as PluginBridgeCallResult;
    expect((png.result as { path: string }).path).toBe("m/tex/skin a.png");
    expect(fs.reads).toEqual([`${ROOT}/m/robot.gltf`, `${ROOT}/m/robot.bin`, `${ROOT}/m/tex/skin a.png`]);
  });

  it("reads the model itself to learn its references when the frame asks for a resource first", async () => {
    const fs = bytesFileSystem(files());
    const session = viewerSession(fs);
    const bin = (await session.handle(request(VIEWER_READ_RESOURCE, { model: "m/robot.gltf", uri: "robot.bin" }))) as PluginBridgeCallResult;
    expect(bin.type).toBe("cadre-plugin-bridge.result");
    expect(fs.reads).toEqual([`${ROOT}/m/robot.gltf`, `${ROOT}/m/robot.bin`]);
  });

  it("refuses a resource the model does not name, wherever it lives, and reads nothing for it", async () => {
    const fs = bytesFileSystem(files());
    const session = viewerSession(fs);
    await session.handle(request(VIEWER_READ, { path: "m/robot.gltf" }));
    for (const uri of ["stray.png", "../secret.png", "robot.env", "tex/skin a.png", "", 3]) {
      const response = (await session.handle(request(VIEWER_READ_RESOURCE, { model: "m/robot.gltf", uri }))) as PluginBridgeCallError;
      expect(response.type, String(uri)).toBe("cadre-plugin-bridge.error");
      expect(response.message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(fs.reads).toEqual([`${ROOT}/m/robot.gltf`]);
  });

  it("refuses a named resource that is not a model resource by extension, or that a bad uri would place outside", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/m/odd.gltf`]: gltfBytes("../secret.png", "notes.txt", "/abs.png"),
      [`${ROOT}/secret.png`]: bytes(1),
      [`${ROOT}/m/notes.txt`]: bytes(2),
    });
    const session = viewerSession(fs);
    for (const uri of ["../secret.png", "notes.txt", "/abs.png"]) {
      const response = (await session.handle(request(VIEWER_READ_RESOURCE, { model: "m/odd.gltf", uri }))) as PluginBridgeCallError;
      expect(response.type, uri).toBe("cadre-plugin-bridge.error");
    }
    expect(fs.reads).toEqual([`${ROOT}/m/odd.gltf`]);
  });
});

describe("viewer.theme and viewer.rendered", () => {
  it("reports whether the page is dark", async () => {
    const session = viewerSession(bytesFileSystem({}), { dark: true });
    const response = (await session.handle(request(VIEWER_THEME))) as PluginBridgeCallResult;
    expect(response.result).toEqual({ dark: true });
  });

  it("passes a frame's rendered report to the page, trimmed, and refuses a malformed one", async () => {
    const reports: [PluginBridgeIdentity, ViewerRendered][] = [];
    const session = viewerSession(bytesFileSystem({}), { onRendered: (identity, report) => { reports.push([identity, report]); } });
    expect(((await session.handle(request(VIEWER_RENDERED, { model: "a.glb", ok: true }))) as PluginBridgeCallResult).result).toBe(true);
    await session.handle(request(VIEWER_RENDERED, { model: "b.gltf", ok: false, error: "x".repeat(600) }));
    expect(reports.map(([identity, report]) => [identity.instanceId, report])).toEqual([
      ["instance-1", { model: "a.glb", ok: true }],
      ["instance-1", { model: "b.gltf", ok: false, error: "x".repeat(500) }],
    ]);
    const bad = (await session.handle(request(VIEWER_RENDERED, { ok: true }))) as PluginBridgeCallError;
    expect(bad.type).toBe("cadre-plugin-bridge.error");
    expect(reports).toHaveLength(2);
  });
});

describe("the contract's glTF helpers", () => {
  it("names a model by extension only", () => {
    expect(isModelPath("a/b/Crate.GLB")).toBe("glb");
    expect(isModelPath("scene.gltf")).toBe("gltf");
    expect(isModelPath("scene.gltf.bak")).toBeUndefined();
    expect(isModelPath(".glb")).toBeUndefined();
    expect(isModelPath("model.obj")).toBeUndefined();
  });

  it("reads the document out of a GLB's first chunk or a .gltf's text, and refuses anything else", () => {
    const doc = { asset: { version: "2.0" }, buffers: [{ uri: "a.bin", byteLength: 4 }] };
    const json = new TextEncoder().encode(JSON.stringify(doc));
    const padded = json.byteLength + ((4 - (json.byteLength % 4)) % 4);
    const glb = new Uint8Array(20 + padded);
    const view = new DataView(glb.buffer);
    view.setUint32(0, 0x46546c67, true);
    view.setUint32(4, 2, true);
    view.setUint32(8, glb.byteLength, true);
    view.setUint32(12, padded, true);
    view.setUint32(16, 0x4e4f534a, true);
    glb.set(json, 20);
    glb.fill(0x20, 20 + json.byteLength);
    expect(isGlb(glb)).toBe(true);
    expect(isGlb(json)).toBe(false);
    expect(gltfJsonOf(glb)).toEqual(doc);
    expect(gltfJsonOf(json)).toEqual(doc);
    expect(gltfJsonOf(json.buffer)).toEqual(doc);
    view.setUint32(16, 0x004e4942, true);
    expect(() => gltfJsonOf(glb)).toThrow(/first chunk/);
    expect(() => gltfJsonOf(new TextEncoder().encode("not json"))).toThrow();
  });

  it("resolves a sibling beside the model and refuses anything that leaves its folder", () => {
    expect(resolveGltfSibling("assets/robot/robot.gltf", "robot.bin")).toBe("assets/robot/robot.bin");
    expect(resolveGltfSibling("assets/robot/robot.gltf", "./textures/skin%20a.png")).toBe("assets/robot/textures/skin a.png");
    expect(resolveGltfSibling("robot.gltf", "robot.bin")).toBe("robot.bin");
    for (const bad of ["../other.bin", "textures/../../x.bin", "textures/../x.bin", "/abs.bin", "\\abs.bin", "C:/x.bin", "http://h/x.bin", "data:application/octet-stream;base64,AA==", "%E0%A4%A", ""]) {
      expect(resolveGltfSibling("assets/robot/robot.gltf", bad), bad).toBeUndefined();
    }
  });

  it("collects the external buffer and image uris once each, skipping data: ones", () => {
    const json = {
      buffers: [{ uri: "robot.bin" }, { uri: "data:application/octet-stream;base64,AA==" }, { byteLength: 4 }],
      images: [{ uri: "skin.png" }, { uri: "robot.bin" }, { bufferView: 0 }],
    };
    expect(collectGltfExternalUris(json)).toEqual(["robot.bin", "skin.png"]);
    expect(collectGltfExternalUris(null)).toEqual([]);
    expect(collectGltfExternalUris({ buffers: "nope" })).toEqual([]);
  });

  it("names the required extensions this frame cannot decode", () => {
    expect(requiredUnsupportedExtensions({ extensionsRequired: ["KHR_draco_mesh_compression", "KHR_materials_unlit"] })).toEqual(["KHR_draco_mesh_compression"]);
    expect(requiredUnsupportedExtensions({ extensionsUsed: ["KHR_draco_mesh_compression"] })).toEqual([]);
    expect(requiredUnsupportedExtensions(undefined)).toEqual([]);
  });
});
