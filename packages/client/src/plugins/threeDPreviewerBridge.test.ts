import { setPluginHostRuntime, resetPluginHostRuntime } from "./hostRuntime.js";
/**
 * The host side of cadre.3d-previewer, driven through the real `PluginBridgeSession` so what is checked
 * is what a frame's message becomes: a bounded scan of the workspace, one model's bytes as a
 * transferred buffer, a model's own resources and no others, and a refusal -- readable or generic,
 * as the contract says -- for everything the frame must not have.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LIST_JSON_BUDGET_BYTES,
  LIST_MAX_FILES,
  MAX_MODEL_BYTES,
  MAX_MODEL_TOTAL_BYTES,
  PBR_ASSET,
  PBR_LIST,
  PBR_READ,
  PBR_READ_RESOURCE,
  PBR_RENDERED,
  collectGltfExternalUris,
  gltfJsonOf,
  isGlb,
  isModelPath,
  isSkippedDirectory,
  isViewerRefusal,
  requiredUnsupportedExtensions,
  resolveGltfSibling,
  type ViewerList,
  type ViewerRefusal,
  type ViewerRendered,
} from "@cadre/3d-previewer-plugin/contract";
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
import { fenceViewerPath, fitListToBudget, registerThreeDPreviewerBridge, scanModelFiles, viewerStrings } from "./threeDPreviewerBridge.js";

const IDENTITY = {
  pluginId: "cadre.3d-previewer",
  contributionId: "cadre.3d-previewer.editor",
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
  readAsset?(name: "studio" | "sunset" | "outdoor" | "sunrise" | "night"): Promise<Uint8Array>;
}

function viewerSession(fs: FileSystem | undefined, options: SessionOptions = {}): PluginBridgeSession {
  const root = "root" in options ? options.root : ROOT;
  registerThreeDPreviewerBridge({
    workspaceFor: (machineId, sessionId) => (machineId === IDENTITY.machineId && sessionId === IDENTITY.sessionId ? root : undefined),
    fileSystemFor: (machineId) => (machineId === IDENTITY.machineId ? fs : undefined),
    isDark: () => options.dark === true,
    ...(options.onRendered === undefined ? {} : { onRendered: options.onRendered }),
    ...(options.readAsset === undefined ? {} : { readAsset: options.readAsset }),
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
  resetPluginHostRuntime();
});

describe("scanModelFiles", () => {
  it("lists .glb, .gltf and .fbx files case-insensitively, sorted, and nothing else", async () => {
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
      { relative: "art/legacy.fbx", kind: "fbx", size: 1 },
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

describe("pbr.list", () => {
  it("answers the scan with the host's theme and catalogue", async () => {
    const session = viewerSession(bytesFileSystem({ [`${ROOT}/assets/crate.glb`]: bytes(1, 2, 3) }), { dark: true });
    const response = (await session.handle(request(PBR_LIST))) as PluginBridgeCallResult;
    expect(response.type).toBe("cadre-plugin-bridge.result");
    const list = response.result as ViewerList;
    expect(list.files).toEqual([{ relative: "assets/crate.glb", kind: "glb", size: 3 }]);
    expect(list.truncated).toBe(false);
    expect(list.dark).toBe(true);
    expect(list.strings.refresh).toBe("Refresh");
    expect(list.strings.unsupported.length).toBeGreaterThan(0);
  });

  it("is a readable refusal, not a generic one, when the session has no live workspace or the root will not list", async () => {
    const gone = viewerSession(bytesFileSystem({}), { root: undefined });
    const noWorkspace = (await gone.handle(request(PBR_LIST))) as PluginBridgeCallResult;
    expect(noWorkspace.type).toBe("cadre-plugin-bridge.result");
    expect((noWorkspace.result as ViewerRefusal).error).toMatch(/workspace/);
    resetPluginBridgeMethods();
  resetPluginHostRuntime();
    const unlistable = viewerSession(bytesFileSystem({}));
    const unreadable = (await unlistable.handle(request(PBR_LIST))) as PluginBridgeCallResult;
    expect((unreadable.result as ViewerRefusal).error).toMatch(/could not be listed/);
  });
});

describe("pbr.read", () => {
  it("checks actual retained model bytes after receipt inspection and refuses later replacement",async () => {
    const {createHash,webcrypto} = await import("node:crypto");vi.stubGlobal("crypto",webcrypto);
    try {
      const original = bytes(9,8,7,6),hash = createHash("sha256").update(original).digest("hex"),path = `assets/imported/models/${hash}.glb`;
      const files = {[`${ROOT}/${path}`]:original},session = viewerSession(bytesFileSystem(files));
      const valid = await session.handle(request(PBR_READ,{path}));expect(valid?.type).toBe("cadre-plugin-bridge.result");
      files[`${ROOT}/${path}`] = bytes(1,2,3,4);
      for(const relative of [path,"/"+path,path.replaceAll("/","\\"),path.replace("/models/","/models/./")]) {
        const changed = await session.handle(request(PBR_READ,{path:relative}));expect(changed?.type).toBe("cadre-plugin-bridge.error");
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it.each<{ alias: string; path(hash: string): string }>([
    { alias: "directory casing", path: hash => `Assets/Imported/Models/${hash}.glb` },
    { alias: "hash casing", path: hash => `assets/imported/models/${hash.toUpperCase()}.glb` },
    { alias: "extension casing", path: hash => `assets/imported/models/${hash}.GLB` },
    { alias: "combined casing", path: hash => `ASSETS/IMPORTED/MODELS/${hash.toUpperCase()}.GLB` },
    { alias: "leading slash and casing", path: hash => `/Assets/Imported/Models/${hash.toUpperCase()}.GLB` },
    { alias: "backslashes and casing", path: hash => `Assets\\Imported\\Models\\${hash.toUpperCase()}.GLB` },
  ])("checks retained bytes through actual bridge reads with $alias on a case-insensitive filesystem", async ({ path: alias }) => {
    const { createHash, webcrypto } = await import("node:crypto");
    vi.stubGlobal("crypto", webcrypto);
    try {
      const original = bytes(9, 8, 7, 6), hash = createHash("sha256").update(original).digest("hex");
      const canonical = `${ROOT}/assets/imported/models/${hash}.glb`, files = { [canonical]: original };
      const fs = bytesFileSystem(files), read = fs.readFileBytes!.bind(fs), stat = fs.stat.bind(fs);
      // Simulate case-insensitive file lookup at the FS seam, leaving the root fence intact.
      const lookup = (path: string) => Object.keys(files).find(key => key.toLowerCase() === path.toLowerCase()) ?? path;
      fs.stat = path => stat(lookup(path));
      fs.readFileBytes = vi.fn(path => read(lookup(path)));
      const session = viewerSession(fs), path = alias(hash);
      const valid = await session.handle(request(PBR_READ, { path }));
      expect(valid?.type).toBe("cadre-plugin-bridge.result");
      expect(fs.readFileBytes).toHaveBeenCalledWith(fenceViewerPath(ROOT, path));
      files[canonical] = bytes(1, 2, 3, 4);
      const changed = await session.handle(request(PBR_READ, { path })) as PluginBridgeCallError;
      expect(changed.type).toBe("cadre-plugin-bridge.error");
      expect(changed.message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
      expect(fs.reads).toEqual([canonical, canonical]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("hands the frame a model's bytes as a transferred buffer, with the relative path echoed", async () => {
    const fs = bytesFileSystem({ [`${ROOT}/assets/crate.glb`]: bytes(9, 8, 7, 6) });
    const session = viewerSession(fs);
    const response = (await session.handle(request(PBR_READ, { path: "assets/crate.glb" }))) as PluginBridgeCallResult;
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
      const response = (await session.handle(request(PBR_READ, { path: refused }))) as PluginBridgeCallError;
      expect(response.type, refused).toBe("cadre-plugin-bridge.error");
      expect(response.message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(fs.reads).toEqual([]);
  });

  it("refuses a path outside the workspace with the bridge's generic failure, reading nothing", async () => {
    const fs = bytesFileSystem({ [`${ROOT}/assets/crate.glb`]: bytes(1) });
    const session = viewerSession(fs);
    for (const bad of ["../crate.glb", "D:/crate.glb", 7, undefined]) {
      const response = (await session.handle(request(PBR_READ, bad === undefined ? {} : { path: bad }))) as PluginBridgeCallError;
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
    const response = (await session.handle(request(PBR_READ, { path: "assets/huge.glb" }))) as PluginBridgeCallResult;
    expect(response.type).toBe("cadre-plugin-bridge.result");
    expect((response.result as ViewerRefusal).error).toMatch(/32 MiB/);
    expect(readSpy).not.toHaveBeenCalled();
    // The contract's ceiling is the bridge's, so a file that passes here is one the bridge will post.
    expect(MAX_MODEL_BYTES).toBe(PLUGIN_BRIDGE_MAX_BLOB_BYTES);
  });

  it("is refused for a machine the page has no filesystem for", async () => {
    const session = viewerSession(undefined);
    const response = (await session.handle(request(PBR_READ, { path: "assets/crate.glb" }))) as PluginBridgeCallResult;
    expect((response.result as ViewerRefusal).error).toMatch(/workspace/);
  });
});

describe("pbr.readResource", () => {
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
    // The read and resource call deliberately spell the same model differently: the host keys the
    // canonical fenced path, so aliases cannot create independent budgets or serialization tails.
    await session.handle(request(PBR_READ, { path: "m/./robot.gltf" }));
    const bin = (await session.handle(request(PBR_READ_RESOURCE, { model: "m/robot.gltf", uri: "robot.bin" }))) as PluginBridgeCallResult;
    expect(bin.type).toBe("cadre-plugin-bridge.result");
    const payload = bin.result as { bytes: ArrayBuffer; path: string };
    expect([...new Uint8Array(payload.bytes)]).toEqual([1, 2, 3, 4]);
    expect(payload.path).toBe("m/robot.bin");
    const png = (await session.handle(request(PBR_READ_RESOURCE, { model: "m/robot.gltf", uri: "tex/skin%20a.png" }))) as PluginBridgeCallResult;
    expect((png.result as { path: string }).path).toBe("m/tex/skin a.png");
    expect(fs.reads).toEqual([`${ROOT}/m/robot.gltf`, `${ROOT}/m/robot.bin`, `${ROOT}/m/tex/skin a.png`]);
  });

  it("refuses a resource until that exact model has been read", async () => {
    const fs = bytesFileSystem(files());
    const session = viewerSession(fs);
    const bin = (await session.handle(request(PBR_READ_RESOURCE, { model: "m/robot.gltf", uri: "robot.bin" }))) as PluginBridgeCallError;
    expect(bin.type).toBe("cadre-plugin-bridge.error");
    expect(fs.reads).toEqual([]);
  });

  it("refuses a resource the model does not name, wherever it lives, and reads nothing for it", async () => {
    const fs = bytesFileSystem(files());
    const session = viewerSession(fs);
    await session.handle(request(PBR_READ, { path: "m/robot.gltf" }));
    for (const uri of ["stray.png", "../secret.png", "robot.env", "tex/skin a.png", "", 3]) {
      const response = (await session.handle(request(PBR_READ_RESOURCE, { model: "m/robot.gltf", uri }))) as PluginBridgeCallError;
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
    await session.handle(request(PBR_READ, { path: "m/odd.gltf" }));
    for (const uri of ["../secret.png", "notes.txt", "/abs.png"]) {
      const response = (await session.handle(request(PBR_READ_RESOURCE, { model: "m/odd.gltf", uri }))) as PluginBridgeCallError;
      expect(response.type, uri).toBe("cadre-plugin-bridge.error");
    }
    expect(fs.reads).toEqual([`${ROOT}/m/odd.gltf`]);
  });

  it("lets an FBX loader read only allowlisted files below the model's directory", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/m/robot.fbx`]: bytes(1),
      [`${ROOT}/m/textures/skin.png`]: bytes(2),
      [`${ROOT}/m/textures/payload.bin`]: bytes(5),
      [`${ROOT}/secret.png`]: bytes(3),
      [`${ROOT}/m/notes.txt`]: bytes(4),
    });
    const session = viewerSession(fs);
    const fabricated = (await session.handle(request(PBR_READ_RESOURCE, {
      model: "m/fake.fbx",
      uri: "textures/skin.png",
    }))) as PluginBridgeCallError;
    expect(fabricated.type).toBe("cadre-plugin-bridge.error");
    expect(fs.reads).toEqual([]);
    await session.handle(request(PBR_READ, { path: "m/robot.fbx" }));
    const ok = (await session.handle(request(PBR_READ_RESOURCE, {
      model: "m/robot.fbx",
      uri: "textures/skin.png",
    }))) as PluginBridgeCallResult;
    expect((ok.result as { path: string }).path).toBe("m/textures/skin.png");
    for (const uri of ["../secret.png", "notes.txt", "textures/payload.bin", "/secret.png"]) {
      const refused = (await session.handle(request(PBR_READ_RESOURCE, {
        model: "m/robot.fbx",
        uri,
      }))) as PluginBridgeCallError;
      expect(refused.type, uri).toBe("cadre-plugin-bridge.error");
      expect(refused.message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(fs.reads).toEqual([`${ROOT}/m/robot.fbx`, `${ROOT}/m/textures/skin.png`]);
  });

  it("serializes concurrent resource reads and refuses the one that would cross the aggregate budget before reading it", async () => {
    const model = gltfBytes("0.bin", "1.png", "2.png", "3.png");
    const files: Record<string, Uint8Array> = { [`${ROOT}/m/model.gltf`]: model };
    const sizes: Record<string, number> = {};
    for (const name of ["0.bin", "1.png", "2.png", "3.png"]) {
      const path = `${ROOT}/m/${name}`;
      files[path] = bytes(1);
      sizes[path] = MAX_MODEL_BYTES;
    }
    const fs = bytesFileSystem(files, sizes);
    const session = viewerSession(fs);
    await session.handle(request(PBR_READ, { path: "m/model.gltf" }));
    const answers = await Promise.all(["0.bin", "1.png", "2.png", "3.png"].map((uri) =>
      session.handle(request(PBR_READ_RESOURCE, { model: "m/model.gltf", uri }))));
    expect(MAX_MODEL_TOTAL_BYTES).toBe(4 * MAX_MODEL_BYTES);
    expect(answers.filter((answer) => isViewerRefusal((answer as PluginBridgeCallResult).result))).toHaveLength(1);
    expect(fs.reads).toHaveLength(4); // the model and three resources; the fourth stopped at stat
  });

  it("keeps a model reread on the same serialization tail as its resource reads", async () => {
    const fs = bytesFileSystem({
      [`${ROOT}/m/model.gltf`]: gltfBytes("data.bin"),
      [`${ROOT}/m/data.bin`]: bytes(1),
    });
    const read = fs.readFileBytes!.bind(fs);
    let active = 0;
    let maximum = 0;
    fs.readFileBytes = async (path) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
      try {
        return await read(path);
      } finally {
        active -= 1;
      }
    };
    const session = viewerSession(fs);
    await session.handle(request(PBR_READ, { path: "m/model.gltf" }));
    maximum = 0;
    await Promise.all([
      session.handle(request(PBR_READ_RESOURCE, { model: "m/model.gltf", uri: "data.bin" })),
      session.handle(request(PBR_READ, { path: "m/model.gltf" })),
      session.handle(request(PBR_READ_RESOURCE, { model: "m/model.gltf", uri: "data.bin" })),
    ]);
    expect(maximum).toBe(1);
  });

  it("keeps queued and new rereads on one tail after a reread fails", async () => {
    const fs = bytesFileSystem({ [`${ROOT}/m/model.gltf`]: gltfBytes("data.bin") });
    const read = fs.readFileBytes!.bind(fs);
    const session = viewerSession(fs);
    await session.handle(request(PBR_READ, { path: "m/model.gltf" }));
    let failNext = true;
    let active = 0;
    let maximum = 0;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const successfulReadStarted = new Promise<void>((resolveStarted) => { started = resolveStarted; });
    fs.readFileBytes = async (path) => {
      if (failNext) {
        failNext = false;
        throw new Error("model changed during reread");
      }
      active += 1;
      maximum = Math.max(maximum, active);
      started();
      await gate;
      try {
        return await read(path);
      } finally {
        active -= 1;
      }
    };
    const failed = session.handle(request(PBR_READ, { path: "m/model.gltf" }));
    const queued = session.handle(request(PBR_READ, { path: "m/model.gltf" }));
    await failed;
    await successfulReadStarted;
    const newcomer = session.handle(request(PBR_READ, { path: "m/./model.gltf" }));
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    expect(maximum).toBe(1);
    release();
    await Promise.all([queued, newcomer]);
  });

  it("refuses a new model while every bounded cache entry is busy instead of evicting a live budget", async () => {
    const files: Record<string, Uint8Array> = {};
    for (let index = 0; index <= 16; index += 1) files[`${ROOT}/m/${index}.gltf`] = gltfBytes("data.bin");
    const fs = bytesFileSystem(files);
    const read = fs.readFileBytes!.bind(fs);
    let started = 0;
    let release!: () => void;
    let allStarted!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const sixteenStarted = new Promise<void>((resolveStarted) => { allStarted = resolveStarted; });
    fs.readFileBytes = async (path) => {
      started += 1;
      if (started === 16) allStarted();
      await gate;
      return await read(path);
    };
    const session = viewerSession(fs);
    const busy = Array.from({ length: 16 }, (_, index) =>
      session.handle(request(PBR_READ, { path: `m/${index}.gltf` })));
    await sixteenStarted;
    const overflowPromise = session.handle(request(PBR_READ, { path: "m/16.gltf" }));
    await Promise.resolve();
    release();
    const overflow = (await overflowPromise) as PluginBridgeCallError;
    await Promise.all(busy);
    expect(overflow.type).toBe("cadre-plugin-bridge.error");
    expect(fs.reads).toHaveLength(16);
  });

  it("treats a URI query or fragment as metadata, not part of the sibling filename", async () => {
    const uri = "robot.bin?v=1#mesh";
    const fs = bytesFileSystem({
      [`${ROOT}/m/robot.gltf`]: gltfBytes(uri),
      [`${ROOT}/m/robot.bin`]: bytes(1, 2),
    });
    const session = viewerSession(fs);
    await session.handle(request(PBR_READ, { path: "m/robot.gltf" }));
    const answer = (await session.handle(request(PBR_READ_RESOURCE, {
      model: "m/robot.gltf",
      uri,
    }))) as PluginBridgeCallResult;
    expect((answer.result as { path: string }).path).toBe("m/robot.bin");
    expect(fs.reads).toEqual([`${ROOT}/m/robot.gltf`, `${ROOT}/m/robot.bin`]);
  });
});

describe("pbr.asset and pbr.rendered", () => {
  it("hands over a named bundled HDR once and refuses an unknown asset", async () => {
    const readAsset = vi.fn(async () => bytes(1, 2, 3));
    const session = viewerSession(bytesFileSystem({}), { readAsset });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = (await session.handle(request(PBR_ASSET, { name: "studio" }))) as PluginBridgeCallResult;
      expect([...new Uint8Array((response.result as { bytes: ArrayBuffer }).bytes)]).toEqual([1, 2, 3]);
    }
    expect(readAsset).toHaveBeenCalledOnce();
    const bad = (await session.handle(request(PBR_ASSET, { name: "moon" }))) as PluginBridgeCallError;
    expect(bad.type).toBe("cadre-plugin-bridge.error");
  });

  it("passes a frame's rendered report to the page, trimmed, and refuses a malformed one", async () => {
    const reports: [PluginBridgeIdentity, ViewerRendered][] = [];
    const session = viewerSession(bytesFileSystem({}), { onRendered: (identity, report) => { reports.push([identity, report]); } });
    expect(((await session.handle(request(PBR_RENDERED, { model: "a.glb", ok: true }))) as PluginBridgeCallResult).result).toBe(true);
    await session.handle(request(PBR_RENDERED, { model: "b.gltf", ok: false, error: "x".repeat(600) }));
    expect(reports.map(([identity, report]) => [identity.instanceId, report])).toEqual([
      ["instance-1", { model: "a.glb", ok: true }],
      ["instance-1", { model: "b.gltf", ok: false, error: "x".repeat(500) }],
    ]);
    const bad = (await session.handle(request(PBR_RENDERED, { ok: true }))) as PluginBridgeCallError;
    expect(bad.type).toBe("cadre-plugin-bridge.error");
    expect(reports).toHaveLength(2);
  });
});

describe("the contract's glTF helpers", () => {
  it("names a model by extension only", () => {
    expect(isModelPath("a/b/Crate.GLB")).toBe("glb");
    expect(isModelPath("scene.gltf")).toBe("gltf");
    expect(isModelPath("scene.FBX")).toBe("fbx");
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
    expect(resolveGltfSibling("assets/robot/robot.gltf", "robot.bin?v=1#mesh")).toBe("assets/robot/robot.bin");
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


describe("scene improvement provenance", () => {
  it("remembers scenes per workspace and keeps other workspaces independent", async () => {
    const storage = new Map<string,string>();
    vi.stubGlobal("localStorage", {getItem:(key:string)=>storage.get(key) ?? null,setItem:(key:string,value:string)=>storage.set(key,value)});
    try {
      const first=viewerSession(undefined,{root:"/garden"});
      await first.handle(request("scene.remember",{projectId:".",path:"res://scenes/garden.tscn"}));
      expect(await first.handle(request("scene.capabilities",{}))).toMatchObject({result:{preferredScene:{projectId:".",path:"res://scenes/garden.tscn"}}});
      first.dispose();
      const second=viewerSession(undefined,{root:"/different-game"});
      expect(await second.handle(request("scene.capabilities",{}))).toMatchObject({result:{preferredScene:null}});
      second.dispose();
    } finally { vi.unstubAllGlobals(); }
  });
  it("uses daemon-validated source context and refuses stale scene requests before sending", async () => {
    const sendInput = vi.fn(async (_identity: unknown, _text: string) => true);
    const call = vi.fn(async () => ({ok:true,value:{file:".cadre/scene-assets/cache/verified/preview.glb",scripts:["res://build.gd"]}}));
    setPluginHostRuntime({canWrite:()=>true,call,sendInput,upload:vi.fn(),download:vi.fn()});
    const session = viewerSession(undefined);
    const params = {projectId:".",scene:"res://garden.tscn",nodes:["KeyChest"],fingerprint:"v1",file:"untrusted.glb",prompt:"Improve the wood"};
    const answer = await session.handle(request("scene.improve",params));
    expect(answer).toMatchObject({result:{sent:true}});
    expect(sendInput.mock.calls[0]![1]).toContain("cache/verified/preview.glb");
    expect(sendInput.mock.calls[0]![1]).not.toContain("untrusted.glb");
    call.mockResolvedValueOnce({ok:false,error:{message:"Scene changed"}} as never);
    expect(await session.handle(request("scene.improve",params))).toMatchObject({type:"cadre-plugin-bridge.error"});
    expect(sendInput).toHaveBeenCalledTimes(1);
    session.dispose();
  });
});

it("cancels a pending scene improvement when its frame closes", async () => {
  let resolve!: (value: unknown) => void;
  const waiting = new Promise(r => { resolve = r; });
  const call = vi.fn((_: unknown, method: string) => method === "scene.preview" ? waiting : Promise.resolve({ok:true}));
  const sendInput = vi.fn(async () => true);
  setPluginHostRuntime({canWrite:()=>true,call,sendInput,upload:vi.fn(),download:vi.fn()});
  const session = viewerSession(undefined);
  const pending = session.handle(request("scene.improve", {projectId:".",scene:"res://garden.tscn",nodes:["Chest"],fingerprint:"v1",prompt:"wood grain"}));
  await vi.waitFor(() => expect(call).toHaveBeenCalled());
  session.dispose();
  resolve({ok:true,value:{file:"preview.glb",scripts:[]}});
  await pending;
  expect(sendInput).not.toHaveBeenCalled();
  expect(call.mock.calls.some(c => c[1] === "scene.cancel")).toBe(true);
});
