/**
 * One `initialize()` per page, in **views mode**.
 *
 * ## The override swap, and why it is all-or-nothing
 *
 * `initialize` spreads plain objects, so overlapping service keys silently
 * last-win with no error. `views-service-override` registers all four keys
 * `editor-service-override` registers (`IEditorService`, `IEditorGroupsService`,
 * `ICodeEditorService`, `ITextEditorService`), so spreading both contributes
 * nothing and quietly drops one. `getEditorServiceOverride` is therefore **gone**,
 * not merely reordered - and because that swap replaces those services for the
 * whole app, the dock could not survive alongside it. That is why this landed as
 * one change.
 *
 * Spread order matters in the other direction too: `views-service-override`
 * itself re-spreads `view-common`, `quickaccess` and `keybindings`, configured
 * with `isEditorPartVisible` so the global picker and global keybindings only
 * engage when an editor part is on screen. Ours are spread **before** it so its
 * better-configured versions win.
 *
 * ## Why every VS Code import here is dynamic
 *
 * These packages ship CSS that only Vite's `?inline` plugin can load, so a static
 * import breaks any jsdom test that transitively reaches this module. Keeping the
 * imports lazy is what keeps `services.ts` unreachable from vitest.
 */

import type { IDisposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";

import type { FileSystem } from "../fs/types.js";
import { isUnderRoot, normalize } from "../fs/sandbox.js";
import { platform as defaultPlatform, type Platform } from "../platform/index.js";
import { CADRE_SCHEME, CadreFileSystemProvider, detectWindows, toCadreUri } from "./fsProvider.js";
import { markWorkbenchStarted, trackPartSlot, type PartSlot, type WorkbenchHost } from "./host.js";
import { initSessionPanes } from "./panes.js";
import { registerCadreThemes } from "./theme.js";
import { registerSidebarViews } from "./views.js";

/** Grammars are built-in extensions; importing them registers their contribution. */
const GRAMMARS = [
  () => import("@codingame/monaco-vscode-typescript-basics-default-extension"),
  () => import("@codingame/monaco-vscode-javascript-default-extension"),
  () => import("@codingame/monaco-vscode-json-default-extension"),
  () => import("@codingame/monaco-vscode-markdown-basics-default-extension"),
  () => import("@codingame/monaco-vscode-css-default-extension"),
  () => import("@codingame/monaco-vscode-html-default-extension"),
  () => import("@codingame/monaco-vscode-rust-default-extension"),
  () => import("@codingame/monaco-vscode-python-default-extension"),
  () => import("@codingame/monaco-vscode-go-default-extension"),
  () => import("@codingame/monaco-vscode-shellscript-default-extension"),
  () => import("@codingame/monaco-vscode-yaml-default-extension"),
];

/** The bit of a session this module needs: which machine it is on, and where it is rooted. */
export interface RoutableSession {
  sessionId: string;
  cwd: string;
  machineId: string;
}

/** Session snapshot supplier, injected so this module never imports the store. */
export type SessionSource = () => { sessions: RoutableSession[]; localMachineId: string };
let readSessions: SessionSource = () => ({ sessions: [], localMachineId: "" });
export function setSessionSource(source: SessionSource): void {
  readSessions = source;
}

let hostPlatform: Platform = defaultPlatform;
/** Test/scenario seam: which platform supplies local filesystems. */
export function setWorkbenchPlatform(next: Platform): void {
  hostPlatform = next;
}

// ---------------------------------------------------------------------------
// Machine filesystems
// ---------------------------------------------------------------------------

/**
 * `createLocalFileSystem(root)` is sandboxed to one root, but a machine may host
 * sessions in several checkouts. This dispatches by path to the root-scoped seam
 * that contains it, so one `cadre://<machine>/...` authority can serve them all.
 * A path under no known root throws, which the provider maps to `NoPermissions` -
 * the same answer its own root check would have given.
 */
class MachineFileSystems implements FileSystem {
  private readonly seams = new Map<string, FileSystem>();

  get roots(): string[] {
    return [...this.seams.keys()];
  }

  async ensureRoot(root: string): Promise<boolean> {
    const key = normalize(root);
    if (!key) return false;
    if (this.seams.has(key)) return true;
    const fs = await hostPlatform.createLocalFileSystem(key);
    if (!fs) return false;
    this.seams.set(key, fs);
    return true;
  }

  private seamFor(path: string): FileSystem {
    const probe = normalize(path);
    let best: { fs: FileSystem; length: number } | undefined;
    for (const [root, fs] of this.seams) {
      if (!isUnderRoot(root, probe)) continue;
      if (!best || root.length > best.length) best = { fs, length: root.length };
    }
    if (!best) throw new Error(`EACCES: permission denied, path is outside every known root: ${path}`);
    return best.fs;
  }

  readDir(path: string) {
    return this.seamFor(path).readDir(path);
  }
  readFile(path: string) {
    return this.seamFor(path).readFile(path);
  }
  writeFile(path: string, contents: string) {
    return this.seamFor(path).writeFile(path, contents);
  }
  stat(path: string) {
    return this.seamFor(path).stat(path);
  }
  mkdir(path: string) {
    return this.seamFor(path).mkdir(path);
  }
  delete(path: string, opts: { recursive: boolean }) {
    return this.seamFor(path).delete(path, opts);
  }
  rename(from: string, to: string, opts: { overwrite: boolean }) {
    // Both ends are validated against the same machine by the provider; the
    // *seam* still has to be the one that owns the source root.
    return this.seamFor(from).rename(from, to, opts);
  }
}

const machines = new Map<string, MachineFileSystems>();

function machineFor(machineId: string): MachineFileSystems {
  const key = machineId.toLowerCase();
  let existing = machines.get(key);
  if (!existing) {
    existing = new MachineFileSystems();
    machines.set(key, existing);
  }
  return existing;
}

/**
 * Register a session root so the Explorer (and any editor opened from it) can
 * read it. Returns the `cadre://` URI of the root, or undefined when the platform
 * has no local filesystem (the web build, or a remote machine).
 */
export async function registerWorkspaceRoot(machineId: string, root: string): Promise<string | undefined> {
  if (!machineId || !root) return undefined;
  const machine = machineFor(machineId);
  if (!(await machine.ensureRoot(root))) return undefined;
  return toCadreUri(machineId, root).toString();
}

/** The roots currently registered, as `cadre://` URI strings. */
export function registeredRoots(): string[] {
  const out: string[] = [];
  for (const [machineId, machine] of machines) {
    for (const root of machine.roots) out.push(toCadreUri(machineId, root).toString());
  }
  return out;
}

// ---------------------------------------------------------------------------
// Workspace roots (the Explorer's roots)
// ---------------------------------------------------------------------------

/**
 * The workspace file, and therefore **the storage identity of this app**.
 *
 * `IStorageService` scopes WORKSPACE storage to an IndexedDB database named after
 * `getWorkspaceIdentifier().id`, which for a `workspaceUri` is
 * `hash(workspaceUri.toString())` and for a `folderUri` is `hash(folderUri)`
 * (`platform/workspaces/common/workspaceIdentifier.js`). That is the storage the
 * editor part restores tabs from, so this constant must never change: change it
 * and every user's tab layout is orphaned, silently, in the shape of "the app
 * opened with no tabs".
 *
 * It is a constant **because** it has to be. The cutover keyed the workspace on
 * the first local session's cwd, which made the storage scope depend on which
 * session happened to arrive first - open a different project first and the
 * layout appears to have been lost. A fixed identity is what lets roots come and
 * go without touching storage at all.
 *
 * `vscode-userdata:` is served by an in-memory provider in our override set
 * (`files-service-override` only swaps it for IndexedDB if `createIndexedDBProviders()`
 * is called, and we do not call it), so the file itself is rebuilt from live
 * sessions on every boot. That is the behaviour we want: the *identity* persists,
 * the *folder list* does not, and a root belonging to a session that no longer
 * exists cannot come back from disk.
 *
 * The **file name is user-visible**: `ExplorerView.name` is
 * `ILabelService.getWorkspaceLabel()`, which for a multi-root workspace is the
 * config file's basename plus " (Workspace)". So the file explorer pane is
 * titled "Files (Workspace)" rather than being named after whichever checkout
 * happened to be first.
 */
export const WORKSPACE_CONFIG_URI = URI.from({
  scheme: "vscode-userdata",
  path: "/User/Files.code-workspace",
});

/**
 * Every distinct local session root, registered with the `cadre://` provider.
 *
 * "Distinct" is by `(machine, normalized cwd)`: several sessions in one checkout
 * are one Explorer root, not one root per session. Remote sessions are skipped -
 * there is no filesystem seam to read them through, so a root would resolve to
 * `Unavailable` for every file under it.
 */
async function localSessionRoots(): Promise<URI[]> {
  const { sessions, localMachineId } = readSessions();
  const seen = new Set<string>();
  const roots: URI[] = [];
  // Path case is folded only on Windows, matching `fsProvider`'s single
  // case-folding policy. Folding everywhere would silently merge `/work/Foo` and
  // `/work/foo` - two different checkouts on a case-sensitive filesystem - into
  // one Explorer root, and the second session's tree would simply never appear.
  const windows = detectWindows();
  for (const session of sessions) {
    if (session.machineId !== localMachineId || !session.cwd) continue;
    const root = normalize(session.cwd);
    // The machine id folds unconditionally: it becomes a URI authority, which
    // `URI.toString()` lower-cases, so two ids differing only in case are one
    // machine by construction (see `fsProvider.toAuthority`).
    const key = `${session.machineId.toLowerCase()}|${windows ? root.toLowerCase() : root}`;
    if (!root || seen.has(key)) continue;
    seen.add(key);
    if (!(await registerWorkspaceRoot(session.machineId, root))) continue;
    roots.push(toCadreUri(session.machineId, root));
  }
  return roots;
}

/**
 * Reconcile the Explorer's roots with the open local sessions.
 *
 * Multi-root works here only because the workspace is bootstrapped in
 * `WorkbenchState.WORKSPACE` (a `workspaceUri`, not a `folderUri`). In
 * `WorkbenchState.FOLDER` this is not merely awkward, it is impossible:
 * `AbstractWorkspaceEditingService.doAddFolders` routes a single-folder workspace
 * through `createAndEnterWorkspace` -> `enterWorkspace`, and monaco-vscode-api's
 * `MonacoWorkspaceEditingService` marks `enterWorkspace` `unsupported`, so the
 * call throws `Error: unsupported` and nothing is added. Going the other way and
 * calling `IWorkspaceContextService.updateFolders` directly is worse: it returns
 * early with no error at all when the state is not `WORKSPACE`.
 *
 * Serialized, because two overlapping reconciliations would each diff against the
 * pre-change folder list and add the same root twice.
 *
 * **Resolves `false` rather than rejecting**, and the caller has to care.
 * `addFolders` and `removeFolders` are two calls, so a failure can leave the
 * workspace half-reconciled - a removed root still showing, or a new one absent.
 * Reporting that lets `main.tsx` decline to remember the session set as applied,
 * so the next store change recomputes the diff from what the workspace *actually*
 * holds and finishes the job. Rejecting instead would make every caller's
 * `void sync()` an unhandled rejection, and swallowing it would make a
 * half-applied workspace permanent.
 *
 * **What this deliberately does not undo:** removing a folder does **not**
 * unregister that root from the `cadre://` provider. A file from that checkout
 * may still be open in a tab, and revoking read access underneath it would break
 * a buffer the user can see, to no benefit - the root was legitimately granted by
 * a session that existed. The consequence is stated rather than hidden: provider
 * roots are per-page and only ever grow, so a page that has seen a checkout can
 * still resolve URIs under it after the Explorer stops showing it.
 */
let syncing: Promise<unknown> = Promise.resolve();

export function syncWorkspaceRoots(): Promise<boolean> {
  const run = syncing.then(reconcileWorkspaceRoots, reconcileWorkspaceRoots);
  // The queue chains on a settled promise: a rejected `syncing` would make every
  // later call take the rejection path forever.
  syncing = run.catch(() => false);
  return run;
}

async function reconcileWorkspaceRoots(): Promise<boolean> {
  try {
    await workbenchReady();
    const desired = await localSessionRoots();
    const [{ getService, IWorkspaceContextService }, { IWorkspaceEditingService }] = await Promise.all([
      import("@codingame/monaco-vscode-api"),
      import(
        "@codingame/monaco-vscode-api/vscode/vs/workbench/services/workspaces/common/workspaceEditing.service"
      ),
    ]);
    const contextService = await getService(IWorkspaceContextService);
    // Only our own roots are reconciled. Anything else in the folder list was put
    // there by something that is not this function, and removing it would be a
    // surprise rather than a cleanup.
    const current = contextService
      .getWorkspace()
      .folders.map((folder) => folder.uri)
      .filter((uri) => uri.scheme === CADRE_SCHEME);

    const wanted = new Set(desired.map((uri) => uri.toString()));
    const held = new Set(current.map((uri) => uri.toString()));
    const toAdd = desired.filter((uri) => !held.has(uri.toString()));
    const toRemove = current.filter((uri) => !wanted.has(uri.toString()));
    if (toAdd.length === 0 && toRemove.length === 0) return true;

    const editingService = (await getService(IWorkspaceEditingService)) as unknown as {
      addFolders(folders: { uri: URI }[], donotNotifyError?: boolean): Promise<void>;
      removeFolders(folders: URI[], donotNotifyError?: boolean): Promise<void>;
    };
    // Add before remove: removing the last folder leaves a workspace with none,
    // which collapses the Explorer to an empty tree for the frame in between.
    if (toAdd.length > 0) await editingService.addFolders(toAdd.map((uri) => ({ uri })), true);
    if (toRemove.length > 0) await editingService.removeFolders(toRemove, true);
    return true;
  } catch (err) {
    // Logged, not thrown: the Explorer showing the wrong roots is a degradation,
    // not a reason to break whatever store update triggered this.
    console.error("[cadre] could not reconcile the Explorer roots", err);
    return false;
  }
}

/** Test/inspection seam: the Explorer roots, as `cadre://` URI strings. */
export async function workspaceRoots(): Promise<string[]> {
  await workbenchReady();
  const { getService, IWorkspaceContextService } = await import("@codingame/monaco-vscode-api");
  const contextService = await getService(IWorkspaceContextService);
  return contextService.getWorkspace().folders.map((folder) => folder.uri.toString());
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

let started: Promise<void> | undefined;

/**
 * Initialize VS Code services exactly once for this page.
 *
 * `host` is the `.monaco-workbench` element built imperatively in `main.tsx`
 * before React mounts. Passing it is not optional in views mode: with no
 * container `initialize` falls back to `document.body`, which React does not own
 * either but which puts every part outside the element our layout sizes.
 */
export function initWorkbench(host: WorkbenchHost): Promise<void> {
  started ??= (async () => {
    // Before the first await: `isWorkbenchStarted()` is what tells the rail and
    // the pane bridge that talking to VS Code is allowed, and both can be called
    // from a React effect that lands during this function's awaits.
    markWorkbenchStarted();
    const [
      { initialize },
      { default: getConfigurationServiceOverride },
      { default: getExplorerServiceOverride },
      { default: getFilesServiceOverride, initFile },
      { default: getKeybindingsServiceOverride },
      { default: getLanguagesServiceOverride },
      { default: getModelServiceOverride },
      { default: getQuickAccessServiceOverride },
      { default: getStorageServiceOverride },
      { default: getTextmateServiceOverride },
      { default: getThemeServiceOverride },
      { default: getViewCommonServiceOverride },
      { default: getViewsServiceOverride },
      { registerCadreFileSystemProvider },
    ] = await Promise.all([
      import("@codingame/monaco-vscode-api"),
      import("@codingame/monaco-vscode-configuration-service-override"),
      import("@codingame/monaco-vscode-explorer-service-override"),
      import("@codingame/monaco-vscode-files-service-override"),
      import("@codingame/monaco-vscode-keybindings-service-override"),
      import("@codingame/monaco-vscode-languages-service-override"),
      import("@codingame/monaco-vscode-model-service-override"),
      import("@codingame/monaco-vscode-quickaccess-service-override"),
      import("@codingame/monaco-vscode-storage-service-override"),
      import("@codingame/monaco-vscode-textmate-service-override"),
      import("@codingame/monaco-vscode-theme-service-override"),
      import("@codingame/monaco-vscode-view-common-service-override"),
      import("@codingame/monaco-vscode-views-service-override"),
      import("./fsProvider.js"),
    ]);

    // Side-effect only: sets `self.MonacoEnvironment.getWorker`. It used to be
    // imported by `MonacoEditor.tsx`, which the cutover deleted along with the
    // rest of the hand-rolled editor panel - and VS Code creates its editors
    // itself now, so without it the TextMate worker fails with "You must define
    // a function MonacoEnvironment.getWorkerUrl or MonacoEnvironment.getWorker"
    // and every buffer renders in one colour. Dynamic, because its `?worker`
    // imports only resolve inside Vite and `e2e/screenshots.spec.ts` imports the
    // scenario registry from **Node** to enumerate the scenario ids.
    await import("../editor/monacoSetup.js");

    // Before initialize(): registerCustomProvider calls
    // checkServicesNotInitialized() and throws afterwards.
    await registerCadreFileSystemProvider(
      new CadreFileSystemProvider({
        resolve: (machineId) => {
          const machine = machines.get(machineId.toLowerCase());
          return machine ? { fs: machine, roots: machine.roots } : undefined;
        },
      }),
    );

    /**
     * The workspace: **multi-root from the first frame**, whether or not there is
     * more than one root yet.
     *
     * This is not a cosmetic choice of shape. VS Code has one workspace per page
     * and only a `WorkbenchState.WORKSPACE` one accepts folders afterwards (see
     * `syncWorkspaceRoots`), so a page that boots single-folder can never grow a
     * second root - and the transition that would fix that is the one thing this
     * migration cannot afford, because it re-keys the storage the editor layout
     * restores from.
     *
     * The config file is seeded with whatever roots exist right now, which in the
     * real app is usually none: sessions arrive after `bootConnect`, and each one
     * adds its root through `syncWorkspaceRoots`. Seeding still matters for the
     * scenarios page, where the store is already populated before `initialize`.
     */
    const folders = await localSessionRoots();
    await initFile(
      WORKSPACE_CONFIG_URI,
      JSON.stringify({ folders: folders.map((uri) => ({ uri: uri.toString() })) }),
      { overwrite: true },
    );

    await initialize(
      {
        ...getConfigurationServiceOverride(),
        ...getFilesServiceOverride(),
        ...getModelServiceOverride(),
        // Without this the standalone ILanguageService stays in place, nothing
        // handles `contributes.languages`, and every grammar extension is
        // rejected with "Unknown language in contributes.grammars.language" -
        // leaving the whole buffer one colour.
        ...getLanguagesServiceOverride(),
        ...getTextmateServiceOverride(),
        ...getThemeServiceOverride(),
        // Durable storage. Without it IStorageService is InMemoryStorageService
        // and *nothing* about the layout survives a restart - which is a silent
        // regression, because the editor part still "works".
        ...getStorageServiceOverride(),
        ...getViewCommonServiceOverride(),
        ...getExplorerServiceOverride(),
        ...getKeybindingsServiceOverride(),
        ...getQuickAccessServiceOverride(),
        // Last: it re-spreads view-common/quickaccess/keybindings with the
        // editor-part-aware configuration, and it owns the four editor services.
        ...getViewsServiceOverride(),
      },
      host.container,
      {
        configurationDefaults: {
          /**
           * monaco-vscode-api defaults this to `afterDelay`, and that is not a
           * cosmetic difference: VS Code suppresses the unsaved marker on a tab
           * whose input `isSaving()`, so with autosave on there is **no dirty
           * indication at all** and no close-confirm - both behaviours the dock's
           * `DockTab` had and that this migration is required to preserve.
           * Silently writing files a user (or an agent) is mid-edit on is also
           * the wrong default for a workspace two parties are editing.
           */
          "files.autoSave": "off",
          /**
           * The empty-editor watermark ("Show All Commands", "Open Recent",
           * "Open File", "Open Folder") advertises four IDE affordances CADRE
           * does not implement, on the screen a user sees before anything is
           * open. `EditorGroupWatermark` reads `workbench.tips.enabled`, **not**
           * `workbench.editor.empty.hint` - the latter governs a different hint
           * and changing it does nothing here.
           */
          "workbench.tips.enabled": false,
        },
        workspaceProvider: {
          workspace: { workspaceUri: WORKSPACE_CONFIG_URI },
          trusted: true,
          // Nothing may re-open a different workspace: that would change the
          // storage scope and lose the persisted editor layout.
          open: async () => false,
        },
      },
    );

    await Promise.all(GRAMMARS.map((load) => load()));
    await registerCadreThemes();
    await persistWorkbenchStateOnHide();
    // After initialize, and before any editor is opened: the pane registration
    // is what makes a SessionEditorInput openable at all, and the serializer is
    // what makes a restored session tab come back as a session rather than an
    // unknown editor.
    await registerSidebarViews();
    await initSessionPanes();
  })();
  return started;
}

/**
 * Write the workbench's own state to durable storage now, and resolve when it is
 * there. Inert before `initWorkbench` has installed the storage service.
 *
 * The rollback tests (`e2e/rollback.spec.ts`) need this: they edit the persisted
 * memento from another page, and "the memento is not there yet" and "the memento
 * was never written" look identical from outside.
 */
export let flushWorkbenchState: () => Promise<void> = async () => {};

/**
 * Persist the workbench's own state before the page goes away.
 *
 * Without this **nothing restores**, and the failure is invisible: durable
 * storage is installed, the editor part serializes correctly, `SessionEditorInput`
 * has its `typeId` and serializer - and the WORKSPACE storage scope stays
 * completely empty, because the parts only write their memento in response to
 * `IStorageService.onWillSaveState`, which VS Code fires from a lifecycle
 * shutdown that never happens in an embedded workbench. Verified the hard way:
 * with an explicit `flush()` the key `memento/workbench.parts.editor` appears and
 * both a file tab and a session tab come back; without it the key does not exist
 * at all.
 *
 * `visibilitychange` -> hidden as well as `pagehide`, because that pair is what
 * actually fires across desktop reloads, tab closes and webview backgrounding;
 * `beforeunload` alone is not reliably delivered.
 */
async function persistWorkbenchStateOnHide(): Promise<void> {
  const { getService, IStorageService } = await import("@codingame/monaco-vscode-api");
  const storageService = (await getService(IStorageService)) as unknown as {
    flush(reason?: number): Promise<void>;
  };
  // 1 === WillSaveStateReason.SHUTDOWN. Passed as a literal because the enum is
  // not re-exported from the api entrypoint, and the value is part of a
  // persisted protocol rather than an implementation detail.
  //
  // Assigned to the module-level binding so a test can *await* what the
  // listeners below fire and forget - they cannot await, because `pagehide` is
  // not a place to hold up a navigation.
  flushWorkbenchState = () => storageService.flush(1);
  const flush = () => void flushWorkbenchState();
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
}

/**
 * Open a file in the editor part.
 *
 * Almost nothing calls this: the Explorer opens files itself, which is the point
 * of the cutover. It exists for the scenarios (which need a deterministic open)
 * and for any future "reveal this path" affordance. The root must already be
 * registered, or the provider refuses the read as `NoPermissions`.
 */
export async function openFileEditor(machineId: string, path: string): Promise<void> {
  await workbenchReady();
  const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
  const editorService = await getService(IEditorService);
  await editorService.openEditor({ resource: toCadreUri(machineId, path), options: { pinned: true } });
}

export function workbenchReady(): Promise<void> {
  return started ?? Promise.reject(new Error("initWorkbench() was never called"));
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

export type { WorkbenchPartName } from "../components/WorkbenchPart.js";

/**
 * Attach a workbench part into a React-positioned slot.
 *
 * The element handed in is created here, not by React: React renders an empty
 * wrapper and this appends into it. React renders no children for that wrapper,
 * so reconciliation never touches VS Code's subtree.
 */
export async function attachWorkbenchPart(
  name: "sidebar" | "editor",
  wrapper: HTMLElement,
): Promise<PartSlot> {
  await workbenchReady();
  const [{ attachPart, Parts }, { getService, ILayoutService }] = await Promise.all([
    import("@codingame/monaco-vscode-views-service-override"),
    import("@codingame/monaco-vscode-api"),
  ]);

  const slot = document.createElement("div");
  slot.className = `cadre-part cadre-part-${name}`;
  // A definite box. `layoutPart` reads offsetWidth/offsetHeight, and a flex child
  // with no resolved size lays out at zero and stays there.
  slot.style.position = "relative";
  slot.style.width = "100%";
  slot.style.height = "100%";
  slot.style.minWidth = "0";
  slot.style.minHeight = "0";
  wrapper.append(slot);

  const part = name === "sidebar" ? Parts.SIDEBAR_PART : Parts.EDITOR_PART;
  const attached = attachPart(part, slot);
  const layoutService = (await getService(ILayoutService)) as unknown as {
    getPart(part: unknown): {
      minimumWidth: number;
      maximumWidth: number;
      minimumHeight: number;
      maximumHeight: number;
      layout(width: number, height: number, top: number, left: number): void;
      getContainer(): HTMLElement | undefined;
    };
  };
  return trackPartSlot(slot, layoutService.getPart(part), attached as IDisposable);
}
