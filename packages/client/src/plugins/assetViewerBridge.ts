/**
 * The host side of Asset Viewer 3D: the `viewer.*` bridge methods, answered in this page from the
 * daemon's filesystem seam. Nothing here is a `plugin.call` -- the daemon knows this plugin only as
 * a manifest -- and nothing here writes.
 *
 * `viewer.list` walks the session's workspace for `.glb` / `.gltf` files, bounded in depth, in
 * entries and in answer size, so a monorepo over a relay is a few hundred round trips at most and
 * the answer fits the bridge's JSON ceiling. `viewer.read` hands the frame one *model's* bytes as a
 * transferred `ArrayBuffer`. `viewer.readResource` hands over one of that model's external buffers
 * or images -- and only one the model's own document names: the host parses the model it just
 * read, remembers the `uri`s it references, and refuses a `uri` that is not among them. So a frame
 * cannot read a stray `.png` by inventing a reference, and a `.env` is refused by extension before
 * any read is attempted.
 *
 * Paths cross the bridge relative to the session cwd and are joined and fenced here; a file the
 * bridge would refuse to transfer (`MAX_MODEL_BYTES`) is refused after a `stat`, before its bytes
 * are pulled off the machine.
 *
 * The fence and the allowlists are this page's courtesy, not the boundary. The daemon re-checks
 * every read against the roots it granted (`crates/cadred/src/fs.rs`: projects, worktrees and
 * session cwds, real-path resolved), exactly as it does for the Explorer's own reads. A symlink
 * inside the workspace is therefore the workspace's own business, as it is for the Explorer.
 */

import {
  ASSET_VIEWER_EDITOR_CONTRIBUTION,
  ASSET_VIEWER_PLUGIN_ID,
  LIST_JSON_BUDGET_BYTES,
  LIST_MAX_FILES,
  MAX_MODEL_BYTES,
  MAX_MODEL_RESOURCES,
  SCAN_MAX_DEPTH,
  SCAN_MAX_ENTRIES,
  VIEWER_LIST,
  VIEWER_READ,
  VIEWER_READ_RESOURCE,
  VIEWER_RENDERED,
  VIEWER_THEME,
  collectGltfExternalUris,
  gltfJsonOf,
  isModelPath,
  isSiblingPath,
  isSkippedDirectory,
  isViewerRefusal,
  resolveGltfSibling,
  type ViewerFile,
  type ViewerList,
  type ViewerRefusal,
  type ViewerRendered,
  type ViewerStrings,
  type ViewerTheme,
} from "@cadre/asset-viewer-3d-plugin/contract";
import { isUnderRoot, normalize } from "../fs/sandbox.js";
import type { FileSystem } from "../fs/types.js";
import { t } from "../i18n/index.js";
import {
  pluginBridgeBinaryResult,
  registerPluginBridgeMethod,
  type PluginBridgeBinaryResult,
  type PluginBridgeIdentity,
} from "../workbench/pluginBridge.js";

export const ASSET_VIEWER_BAD_PARAMS = "the parameters for this method are malformed";
export const ASSET_VIEWER_OUTSIDE_WORKSPACE = "the path is not inside this session's workspace";
export const ASSET_VIEWER_NOT_A_MODEL = "the path is not a model or one of a model's resources";
export const ASSET_VIEWER_NOT_REFERENCED = "the model does not reference that resource";
export const ASSET_VIEWER_NO_BYTES = "this machine's filesystem cannot read bytes";

/** What the bridge needs from the page: the session's workspace and the machine's filesystem, read on every call. */
export interface AssetViewerBridgeDeps {
  /** The absolute workspace of this exact machine/session pair, or `undefined` if it is not live. */
  workspaceFor(machineId: string, sessionId: string): string | undefined;
  /** The filesystem seam for a machine, or `undefined` for one the page cannot read. */
  fileSystemFor(machineId: string): FileSystem | undefined;
  /** Is the page painting dark? Defaults to reading the document's own `dark` class. */
  isDark?(): boolean;
  /** Told each time a frame reports a model drawn or failed; the scenario harness listens. */
  onRendered?(identity: PluginBridgeIdentity, report: ViewerRendered): void;
}

export interface ScanLimits {
  maxDepth: number;
  maxEntries: number;
}

const DEFAULT_LIMITS: ScanLimits = { maxDepth: SCAN_MAX_DEPTH, maxEntries: SCAN_MAX_ENTRIES };

/** Thrown by {@link scanModelFiles} when the root itself cannot be listed: a workspace that is gone, not one that is empty. */
export class WorkspaceUnreadable extends Error {
  constructor(root: string) {
    super(`the workspace could not be listed: ${root}`);
    this.name = "WorkspaceUnreadable";
  }
}

/**
 * Every model under `root`, breadth-first, sorted by relative path.
 *
 * A directory below the root that cannot be listed is skipped rather than failing the scan -- a
 * permission error three levels down should not empty the sidebar -- but the root itself failing is
 * a {@link WorkspaceUnreadable}, because an empty sidebar would be a lie about the workspace.
 * `truncated` says something was left out: the entry ceiling, the depth ceiling, a directory that
 * would not list, or more models than one answer carries (`LIST_MAX_FILES`).
 */
export async function scanModelFiles(
  fs: Pick<FileSystem, "readDir">,
  root: string,
  limits: ScanLimits = DEFAULT_LIMITS,
): Promise<{ files: ViewerFile[]; truncated: boolean }> {
  const files: ViewerFile[] = [];
  const queue: { path: string; relative: string; depth: number }[] = [{ path: root, relative: "", depth: 0 }];
  let seen = 0;
  let truncated = false;
  let stop = false;
  while (queue.length > 0 && !stop) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await fs.readDir(dir.path);
    } catch {
      if (dir.depth === 0) throw new WorkspaceUnreadable(root);
      truncated = true;
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > limits.maxEntries) {
        truncated = true;
        stop = true;
        break;
      }
      const relative = dir.relative.length === 0 ? entry.name : `${dir.relative}/${entry.name}`;
      if (entry.isDir) {
        if (isSkippedDirectory(entry.name)) continue;
        if (dir.depth + 1 < limits.maxDepth) queue.push({ path: entry.path, relative, depth: dir.depth + 1 });
        else truncated = true;
        continue;
      }
      const kind = isModelPath(entry.name);
      if (kind === undefined) continue;
      files.push({ relative, kind, ...(entry.size === undefined ? {} : { size: entry.size }) });
    }
  }
  files.sort((a, b) => a.relative.localeCompare(b.relative));
  if (files.length > LIST_MAX_FILES) return { files: files.slice(0, LIST_MAX_FILES), truncated: true };
  return { files, truncated };
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * Trim a list answer until it weighs no more than `budget` bytes of JSON, marking it truncated if
 * anything went. The whole answer, not just the files: the catalogue rides along and counts.
 */
export function fitListToBudget(list: ViewerList, budget: number = LIST_JSON_BUDGET_BYTES): ViewerList {
  const files = [...list.files];
  let truncated = list.truncated;
  while (files.length > 0 && jsonBytes({ ...list, files, truncated: true }) > budget) {
    // Coarse first, so a 300-file list over budget is a handful of encodes rather than hundreds.
    files.splice(-Math.max(1, Math.floor(files.length / 10)));
    truncated = true;
  }
  return { ...list, files, truncated };
}

/**
 * The absolute, normalised path of the workspace-relative one the frame asked for -- if it is a
 * string that stays inside `root` once joined and normalised. A `..` that climbs out, an absolute
 * path, a drive letter or the root itself is a throw, and a throw is what the bridge collapses to
 * its generic refusal: a frame probing the fence learns nothing about the machine from the answer.
 */
export function fenceViewerPath(root: string, requested: unknown): string {
  if (typeof requested !== "string" || requested.trim().length === 0) throw new Error(ASSET_VIEWER_BAD_PARAMS);
  const base = normalize(root);
  // Joined, never trusted as absolute: `/etc/passwd` becomes `<root>/etc/passwd`, and `C:/x` is
  // refused by the drive-letter check below rather than resolving to another volume.
  if (/^[a-zA-Z]:/.test(requested)) throw new Error(ASSET_VIEWER_OUTSIDE_WORKSPACE);
  const path = normalize(`${base}/${requested}`);
  if (path === base || !isUnderRoot(base, path)) throw new Error(ASSET_VIEWER_OUTSIDE_WORKSPACE);
  return path;
}

/** The frame's catalogue, from this page's own. */
export function viewerStrings(): ViewerStrings {
  return {
    title: t("session.assetViewer.title"),
    empty: t("session.assetViewer.empty"),
    refresh: t("session.assetViewer.refresh"),
    grid: t("session.assetViewer.grid"),
    axes: t("session.assetViewer.axes"),
    loading: t("session.assetViewer.loading"),
    truncated: t("session.assetViewer.truncated"),
    tooLarge: t("session.assetViewer.tooLarge"),
    unsupported: t("session.assetViewer.unsupported"),
    noWebgl: t("session.assetViewer.noWebgl"),
    meshes: t("session.assetViewer.meshes"),
    triangles: t("session.assetViewer.triangles"),
    materials: t("session.assetViewer.materials"),
    textures: t("session.assetViewer.textures"),
    size: t("session.assetViewer.size"),
  };
}

function documentIsDark(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark");
}

/** How many models' reference sets the host remembers; the sidebar rarely has more open in flight. */
const REFERENCE_CACHE_ENTRIES = 16;

type Live = { root: string; fs: FileSystem };
type Refusal = "noWorkspace" | "tooLarge" | "unreadable";

/**
 * Register the viewer's methods on the editor contribution's bridge; one disposer for the lot.
 * Idempotent: `registerPluginBridgeMethod` keys on (plugin, contribution, method) and replaces.
 */
export function registerAssetViewerBridge(deps: AssetViewerBridgeDeps): () => void {
  const isDark = deps.isDark ?? documentIsDark;
  const disposers: (() => void)[] = [];
  const register = (method: string, handler: Parameters<typeof registerPluginBridgeMethod>[3]["handler"]) =>
    disposers.push(registerPluginBridgeMethod(ASSET_VIEWER_PLUGIN_ID, ASSET_VIEWER_EDITOR_CONTRIBUTION, method, { handler }));

  /**
   * The `uri`s each model read through this bridge references, keyed by machine, session and
   * model, so `viewer.readResource` answers only for what a model really names. Insertion-ordered;
   * the oldest goes when the cache is full.
   */
  const references = new Map<string, ReadonlySet<string>>();
  const referenceKey = (identity: PluginBridgeIdentity, model: string) => `${identity.machineId}\u0000${identity.sessionId}\u0000${model}`;
  const remember = (key: string, uris: ReadonlySet<string>) => {
    references.delete(key);
    references.set(key, uris);
    while (references.size > REFERENCE_CACHE_ENTRIES) references.delete(references.keys().next().value!);
  };

  // `undefined` when the pair is not live: answered as a refusal the reader can read, because the
  // bridge turns a thrown handler into one generic string on purpose.
  const resolve = (machineId: string, sessionId: string): Live | undefined => {
    const root = deps.workspaceFor(machineId, sessionId);
    const fs = deps.fileSystemFor(machineId);
    return root === undefined || fs === undefined ? undefined : { root, fs };
  };
  const refuse = (key: Refusal): ViewerRefusal => ({ error: t(`session.assetViewer.${key}`) });

  /**
   * One fenced file's bytes, or a readable refusal. `path` is already inside the root. Discriminated
   * by shape rather than `instanceof`: a `Uint8Array` from another realm (a test's `TextEncoder`)
   * is still bytes.
   */
  const readFenced = async (live: Live, path: string): Promise<{ bytes: Uint8Array } | ViewerRefusal> => {
    if (live.fs.readFileBytes === undefined) throw new Error(ASSET_VIEWER_NO_BYTES);
    // Sized before it is read: the bridge would refuse the transfer anyway, and a refusal costs a
    // `stat` rather than pulling 60 MiB off the machine to learn the same thing.
    const stat = await live.fs.stat(path);
    if (stat.isDir) throw new Error(ASSET_VIEWER_NOT_A_MODEL);
    if (stat.size > MAX_MODEL_BYTES) return refuse("tooLarge");
    const bytes = await live.fs.readFileBytes(path);
    if (bytes.byteLength > MAX_MODEL_BYTES) return refuse("tooLarge");
    return { bytes };
  };

  /** The `uri`s a model's document names, parsed from its bytes; a document that will not parse names none. */
  const referencesOf = (bytes: Uint8Array): ReadonlySet<string> => {
    try {
      return new Set(collectGltfExternalUris(gltfJsonOf(bytes)));
    } catch {
      return new Set();
    }
  };

  register(VIEWER_LIST, async (_params, identity): Promise<ViewerList | ViewerRefusal> => {
    const live = resolve(identity.machineId, identity.sessionId);
    if (live === undefined) return refuse("noWorkspace");
    let scan;
    try {
      scan = await scanModelFiles(live.fs, live.root);
    } catch (error) {
      if (error instanceof WorkspaceUnreadable) return refuse("unreadable");
      throw error;
    }
    return fitListToBudget({ files: scan.files, truncated: scan.truncated, dark: isDark(), strings: viewerStrings() });
  });

  register(VIEWER_READ, async (params, identity): Promise<PluginBridgeBinaryResult | ViewerRefusal> => {
    const live = resolve(identity.machineId, identity.sessionId);
    if (live === undefined) return refuse("noWorkspace");
    const relative = (params as { path?: unknown } | null)?.path;
    const path = fenceViewerPath(live.root, relative);
    if (isModelPath(path) === undefined) throw new Error(ASSET_VIEWER_NOT_A_MODEL);
    const read = await readFenced(live, path);
    if (isViewerRefusal(read)) return read;
    remember(referenceKey(identity, relative as string), referencesOf(read.bytes));
    return pluginBridgeBinaryResult(read.bytes, { path: relative as string, size: read.bytes.byteLength });
  });

  register(VIEWER_READ_RESOURCE, async (params, identity): Promise<PluginBridgeBinaryResult | ViewerRefusal> => {
    const live = resolve(identity.machineId, identity.sessionId);
    if (live === undefined) return refuse("noWorkspace");
    const { model, uri } = (params ?? {}) as { model?: unknown; uri?: unknown };
    if (typeof uri !== "string" || uri.length === 0) throw new Error(ASSET_VIEWER_BAD_PARAMS);
    const modelPath = fenceViewerPath(live.root, model);
    if (isModelPath(modelPath) === undefined) throw new Error(ASSET_VIEWER_NOT_A_MODEL);
    // What the model names, from the bytes this bridge read for it -- read again if the frame asks
    // for a resource before (or long after) the model itself.
    const key = referenceKey(identity, model as string);
    let named = references.get(key);
    if (named === undefined) {
      const read = await readFenced(live, modelPath);
      if (isViewerRefusal(read)) return read;
      named = referencesOf(read.bytes);
      remember(key, named);
    }
    if (!named.has(uri) || named.size > MAX_MODEL_RESOURCES) throw new Error(ASSET_VIEWER_NOT_REFERENCED);
    const relative = resolveGltfSibling(model as string, uri);
    if (relative === undefined) throw new Error(ASSET_VIEWER_OUTSIDE_WORKSPACE);
    const path = fenceViewerPath(live.root, relative);
    if (!isSiblingPath(path)) throw new Error(ASSET_VIEWER_NOT_A_MODEL);
    const read = await readFenced(live, path);
    if (isViewerRefusal(read)) return read;
    return pluginBridgeBinaryResult(read.bytes, { path: relative, size: read.bytes.byteLength });
  });

  register(VIEWER_THEME, (): ViewerTheme => ({ dark: isDark() }));

  register(VIEWER_RENDERED, (params, identity): true => {
    const report = (params ?? {}) as Partial<ViewerRendered>;
    if (typeof report.model !== "string" || typeof report.ok !== "boolean") throw new Error(ASSET_VIEWER_BAD_PARAMS);
    deps.onRendered?.(identity, {
      model: report.model,
      ok: report.ok,
      ...(typeof report.error === "string" ? { error: report.error.slice(0, 500) } : {}),
    });
    return true;
  });

  return () => {
    for (const dispose of disposers) dispose();
    references.clear();
  };
}
