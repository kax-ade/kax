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

import { usesWindowsPaths, type PathStyle } from "@cadre/protocol";

import type { FileSystem } from "../fs/types.js";
import { normalize } from "../fs/sandbox.js";
import { CADRE_SCHEME, CadreFileSystemProvider, toCadreUri } from "./fsProvider.js";
import type { WorkspaceRootSpec } from "./roots.js";
import { applyTabHeight } from "./chrome.js";
import { clearWorkbenchProblem, reportWorkbenchProblem } from "./problems.js";
import { registerFileDecorations } from "./fileDecorations.js";
import {
  markWorkbenchStarted,
  trackPartSlot,
  unmarkWorkbenchStarted,
  type PartSlot,
  type WorkbenchHost,
} from "./host.js";
import { installNewFileGuard } from "./newFileGuard.js";
import { initSessionPanes } from "./panes.js";
import { FILE_ICON_THEME_ID, registerCadreThemes, registerFileIconTheme } from "./theme.js";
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

/**
 * What the workbench needs to know about the app's state, injected so this module
 * never imports the store.
 *
 * The two lists are deliberately separate, because **what is readable and what is
 * scoped are not the same set**. `roots` is the workspace's folder list, derived
 * from registered projects and their worktrees (see `roots.ts`). `sessions` is
 * every open session's cwd, and every one of them is registered with the
 * `cadre://` provider whether or not it is a root - otherwise opening a file from
 * a chat in a directory nobody registered fails with `NoPermissions`, which looks
 * like a broken link rather than a missing folder.
 */
export type WorkspaceSource = () => {
  roots: WorkspaceRootSpec[];
  sessions: RoutableSession[];
  localMachineId: string;
};

let readWorkspace: WorkspaceSource = () => ({ roots: [], sessions: [], localMachineId: "" });
export function setWorkspaceSource(source: WorkspaceSource): void {
  readWorkspace = source;
}

// ---------------------------------------------------------------------------
// Machine filesystems
// ---------------------------------------------------------------------------

/**
 * Where a machine's filesystem comes from.
 *
 * In the app this is the daemon seam (`src/fs/daemon.ts`) - one per machine, and the *only*
 * implementation, including for the machine the GUI runs on (D1). It is injected rather than
 * imported so the scenarios can hand in an in-memory fixture, which is what lets the workbench
 * render with no daemon and no Tauri host at all.
 *
 * Returning `undefined` means "this machine has no filesystem here": the root is not registered
 * and is not added to the workspace, rather than being scoped to a provider whose every read fails.
 */
export type MachineFileSystemFactory = (machineId: string) => FileSystem | undefined;

let fileSystemFor: MachineFileSystemFactory = () => undefined;

/** Install the factory. Called once at boot by `main.tsx`, and per scenario by the registry. */
export function setWorkbenchFileSystems(factory: MachineFileSystemFactory): void {
  fileSystemFor = factory;
}

/** The filesystem seam for one machine, shared with read-only plugin bridges. */
export function workbenchFileSystem(machineId: string): FileSystem | undefined {
  return fileSystemFor(machineId);
}

/**
 * How a machine spells its paths, from the roster the store holds (`MachineInfo.pathStyle`).
 *
 * Injected like the filesystem factory and for the same reason - this module never imports the
 * store - but kept **separate** from it, because the two answer for different sets: a machine can
 * have a filesystem here before its roster row has arrived, and a roster row exists for machines
 * whose files nobody has opened. Folding them into one factory would make a missing row look like
 * a missing filesystem, which the Explorer renders as an absent tree.
 *
 * Read on every operation rather than captured, so a row that arrives after the first read (the
 * local daemon's `daemon.info.result` lands after `connectLocal` seeds the roster) is picked up
 * without re-registering anything.
 *
 * `undefined` means the machine has not said - not "posix". Every consumer resolves that through
 * `usesWindowsPaths`, which reads the path rather than this client's platform (#33).
 */
export type MachinePathStyleFactory = (machineId: string) => PathStyle | undefined;

let pathStyleFor: MachinePathStyleFactory = () => undefined;

/** Install the path-style lookup. Called once at boot by `main.tsx`, and per scenario. */
export function setWorkbenchPathStyles(factory: MachinePathStyleFactory): void {
  pathStyleFor = factory;
}

/** Windows path rules for this machine's path? The machine's answer, else the path's own shape. */
function machineWindows(machineId: string, path: string): boolean {
  return usesWindowsPaths(pathStyleFor(machineId), path);
}

/**
 * One machine's filesystem plus the roots the Explorer may address on it.
 *
 * The roots are *not* a sandbox - the daemon's are, and they are the ones that decide (§2.3).
 * These exist so the provider can answer immediately for a path nobody granted, and so the
 * Explorer shows the checkouts we opened rather than the whole disk.
 */
class MachineEntry {
  readonly roots = new Set<string>();

  constructor(readonly fs: FileSystem) {}
}

const machines = new Map<string, MachineEntry>();

function machineFor(machineId: string): MachineEntry | undefined {
  const key = machineId.toLowerCase();
  const existing = machines.get(key);
  if (existing) return existing;
  const fs = fileSystemFor(machineId);
  if (!fs) return undefined;
  const entry = new MachineEntry(fs);
  machines.set(key, entry);
  return entry;
}

/**
 * Register a session root so the `cadre://` provider (and any editor opened over
 * it) can read it. Returns the `cadre://` URI of the root, or undefined when no
 * filesystem is available for that machine.
 */
export async function registerWorkspaceRoot(machineId: string, root: string): Promise<string | undefined> {
  if (!machineId || !root) return undefined;
  const key = normalize(root);
  if (!key) return undefined;
  const machine = machineFor(machineId);
  if (!machine) return undefined;
  machine.roots.add(key);
  return toCadreUri(machineId, root, { windows: machineWindows(machineId, key) }).toString();
}

/** Test seam: forget every registered machine and root, as a fresh page would. */
export function resetWorkbenchFileSystems(): void {
  machines.clear();
}

/** The roots currently registered, as `cadre://` URI strings. */
export function registeredRoots(): string[] {
  const out: string[] = [];
  for (const [machineId, machine] of machines) {
    for (const root of machine.roots) {
      out.push(toCadreUri(machineId, root, { windows: machineWindows(machineId, root) }).toString());
    }
  }
  return out;
}

/**
 * The provider's view of a machine: its filesystem, the roots it may address, and how it spells
 * them. The style is resolved per call rather than stored on the entry, because a roster row can
 * arrive after the machine's filesystem was first registered.
 */
function resolveMachine(machineId: string): { fs: FileSystem; roots: string[]; windows?: boolean } | undefined {
  const machine = machines.get(machineId.toLowerCase());
  if (!machine) return undefined;
  const style = pathStyleFor(machineId);
  return {
    fs: machine.fs,
    roots: [...machine.roots],
    // Left absent when the machine has not said, so the provider infers from the resource rather
    // than being handed this client's platform as if it were an answer.
    ...(style === undefined ? {} : { windows: style === "windows" }),
  };
}

// ---------------------------------------------------------------------------
// Workspace roots (the workspace's folders)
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
 * The name used to be user-visible too - `ExplorerView.name` is
 * `ILabelService.getWorkspaceLabel()`, so the file tree's pane was titled
 * "Files (Workspace)" after this basename. That tree is deleted (`views.tsx`) and
 * nothing renders the workspace label any more, but the name still decides the
 * storage identity above, so it is no freer to change than it ever was.
 */
export const WORKSPACE_CONFIG_URI = URI.from({
  scheme: "vscode-userdata",
  path: "/User/Files.code-workspace",
});

/** One resolved workspace folder: the URI to add, and the name it carries. */
interface WorkspaceFolderSpec {
  uri: URI;
  name: string;
}

/**
 * The workspace's folders, with every readable path registered on the way.
 *
 * Two registrations happen here, and they are not the same set. Every **root**
 * is registered because it is about to become a workspace folder. Every **session
 * cwd** is registered too, root or not, because `registerWorkspaceRoot` is what
 * governs what the `cadre://` provider will *read* - and a file opened from a
 * chat whose checkout nobody registered would otherwise fail as `NoPermissions`.
 * Scoping fewer folders than we can read is a deliberate asymmetry; reading
 * fewer than we scope would be a bug.
 *
 * **Remote machines are included.** They were skipped only while the fan-out
 * transport dropped inbound binary frames, which would have given a workspace that
 * holds a folder it cannot open a file from; the pool now carries them, so the
 * seam really is the same for every machine.
 *
 * The cost is honest rather than hidden: a remote read is sealed by the relay at
 * roughly 883 ms per 10 MiB against 4.9 ms locally, so opening a large file from
 * another machine feels like the network fetch it is. A machine whose transport
 * cannot deliver bytes still fails fast - `Engine.canReceiveBinary` is checked
 * before a read - rather than waiting for chunks that cannot arrive.
 */
async function desiredFolders(): Promise<WorkspaceFolderSpec[]> {
  const { roots, sessions } = readWorkspace();
  for (const session of sessions) {
    if (session.cwd) await registerWorkspaceRoot(session.machineId, session.cwd);
  }
  const seen = new Set<string>();
  const folders: WorkspaceFolderSpec[] = [];
  for (const root of roots) {
    const path = normalize(root.path);
    if (!path) continue;
    if (!(await registerWorkspaceRoot(root.machineId, path))) continue;
    const uri = toCadreUri(root.machineId, path, { windows: machineWindows(root.machineId, path) });
    // The final say on identity is the URI string, not the spec: that is what
    // VS Code compares folders by, and it lower-cases the authority.
    const key = uri.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    folders.push({ uri, name: root.label });
  }
  return folders;
}

/**
 * Reconcile the workspace's roots with the registered projects and their worktrees.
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
 * still resolve URIs under it after the workspace stops holding it.
 */
let syncing: Promise<unknown> = Promise.resolve();

export function syncWorkspaceRoots(): Promise<boolean> {
  const run = syncing.then(reconcileWorkspaceRoots, reconcileWorkspaceRoots);
  // The queue chains on a settled promise: a rejected `syncing` would make every
  // later call take the rejection path forever.
  syncing = run.catch(() => false);
  return run;
}

/** The workbench problem a failed reconcile raises, and a later successful one clears. */
export const WORKSPACE_ROOTS_FAILED = "The workspace folders could not be updated";

async function reconcileWorkspaceRoots(): Promise<boolean> {
  try {
    await workbenchReady();
  } catch (err) {
    // Not surfaced: a workbench that never started already has its own card ("The editor could not
    // start", `main.tsx`), and a second one saying its folders did not update would be noise.
    console.error("[cadre] could not reconcile the workspace roots: the workbench has not started", err);
    return false;
  }
  try {
    const desired = await desiredFolders();
    const [{ getService, IWorkspaceContextService }, { IWorkspaceEditingService }] = await Promise.all([
      import("@codingame/monaco-vscode-api"),
      import(
        "@codingame/monaco-vscode-api/vscode/vs/workbench/services/workspaces/common/workspaceEditing.service"
      ),
    ]);
    const contextService = await getService(IWorkspaceContextService);
    // Only our own roots are reconciled. Anything else in the folder list was put
    // there by something that is not this function, and removing it would be a
    // surprise rather than a cleanup. The index is kept because relabelling a
    // folder is an in-place replacement at that index (see below).
    const current = contextService
      .getWorkspace()
      .folders.map((folder, index) => ({ uri: folder.uri, name: folder.name, index }))
      .filter((folder) => folder.uri.scheme === CADRE_SCHEME);

    const wanted = new Map(desired.map((folder) => [folder.uri.toString(), folder]));
    const held = new Map(current.map((folder) => [folder.uri.toString(), folder]));
    const toAdd = desired.filter((folder) => !held.has(folder.uri.toString()));
    const toRemove = current.filter((folder) => !wanted.has(folder.uri.toString()));
    /**
     * Same folder, different name - a worktree list arriving after its project
     * (`cadre` becoming `cadre (main)`), a branch renamed, a project renamed.
     *
     * This needs its own path because `WorkspaceService.doUpdateFolders` skips
     * any folder whose URI it already holds, so `addFolders` on a folder that is
     * present is a silent no-op and the stale label would never be corrected.
     */
    const toRelabel = current.filter((folder) => {
      const next = wanted.get(folder.uri.toString());
      return next !== undefined && next.name !== folder.name;
    });
    if (toAdd.length === 0 && toRemove.length === 0 && toRelabel.length === 0) return true;

    const editingService = (await getService(IWorkspaceEditingService)) as unknown as {
      addFolders(folders: WorkspaceFolderSpec[], donotNotifyError?: boolean): Promise<void>;
      removeFolders(folders: URI[], donotNotifyError?: boolean): Promise<void>;
      updateFolders(
        index: number,
        deleteCount?: number,
        foldersToAdd?: WorkspaceFolderSpec[],
        donotNotifyError?: boolean,
      ): Promise<void>;
    };
    /**
     * Each new folder is inserted **at its position in the desired list**, one
     * call at a time, rather than appended in a batch.
     *
     * `addFolders` has no index parameter and always appends, which would leave
     * the tree in arrival order: register `zeta` then `cadre` and the tree reads
     * `zeta, cadre` forever, and worse, a worktree list arriving after another
     * project was added puts `cadre (feat/x)` at the bottom, nowhere near the
     * `cadre (main)` it is meant to read as a sibling of. Nothing else recomputes
     * the order, so "the order is wrong" would be permanent rather than transient.
     *
     * Ascending desired order matters: each insert lengthens the list, so by the
     * time folder *i* is inserted every desired folder before it that is going to
     * exist already does, and *i* is its final index.
     */
    const insert = async () => {
      for (const folder of toAdd) {
        await editingService.updateFolders(desired.indexOf(folder), 0, [folder], true);
      }
    };
    const remove = async () => {
      if (toRemove.length > 0) await editingService.removeFolders(toRemove.map((folder) => folder.uri), true);
    };
    /**
     * Which of the two goes first is not a style choice - each order is wrong in
     * the case the other handles.
     *
     * Removing *everything* while adding (a context or workspace switch) has to
     * add first, or the workspace is momentarily empty - and an empty workspace
     * is one nothing can be read from. That is safe here precisely because every
     * old folder is leaving: the survivors are exactly the inserted ones, already
     * in desired order.
     *
     * Removing *some* has to remove first, or an insert index computed against
     * the desired list lands in a list that still contains folders which are
     * about to disappear - putting the new root at the wrong position, where it
     * then stays.
     */
    if (toRemove.length > 0 && toRemove.length === current.length) {
      await insert();
      await remove();
    } else {
      await remove();
      await insert();
    }
    // One `updateFolders(index, 1, [folder])` per relabel: it deletes and
    // re-inserts at the *same* index in a single write, so a renamed root keeps
    // its position instead of jumping to the end of the list. Re-read the
    // positions after the add/remove above, which moved them.
    for (const folder of toRelabel) {
      const next = wanted.get(folder.uri.toString());
      if (!next) continue;
      const at = contextService
        .getWorkspace()
        .folders.findIndex((held) => held.uri.toString() === folder.uri.toString());
      if (at === -1) continue;
      await editingService.updateFolders(at, 1, [next], true);
    }
    rootsFailing = false;
    clearWorkbenchProblem(WORKSPACE_ROOTS_FAILED);
    return true;
  } catch (err) {
    // Not thrown: the workspace holding the wrong roots is a degradation, not a reason to break
    // whatever store update triggered this. But said (#750), with the retry: otherwise the explorer
    // silently shows the wrong checkouts and nothing explains why.
    //
    // **Once per failure streak.** A failed sync is retried on every store change (`main.tsx` leaves
    // `syncedRoots` unset on purpose), which is every transcript line; re-reporting each time would
    // bring a dismissed card straight back and log a line per event. The streak ends at the next
    // success, and a failure after that is new and is said again.
    if (!rootsFailing) {
      rootsFailing = true;
      reportWorkbenchProblem(WORKSPACE_ROOTS_FAILED, err, { retry: () => { void syncWorkspaceRoots(); } });
    }
    return false;
  }
}

/** Whether the last reconcile failed and has already been reported. See the catch above. */
let rootsFailing = false;

/** Test seam: behave as if the workbench had started, so the reconcile's own failures are reachable. */
export function markWorkbenchStartedForTests(): void {
  started = Promise.resolve();
  rootsFailing = false;
}

/** Test/inspection seam: the workspace roots, as `cadre://` URI strings. */
export async function workspaceRoots(): Promise<string[]> {
  return (await workspaceFolders()).map((folder) => folder.uri);
}

/**
 * Test/inspection seam: the workspace roots *with their labels*.
 *
 * Separate from `workspaceRoots` because the label is the half a URI list cannot
 * show, and it is the half this design turns on.
 */
export async function workspaceFolders(): Promise<{ uri: string; name: string }[]> {
  await workbenchReady();
  const { getService, IWorkspaceContextService } = await import("@codingame/monaco-vscode-api");
  const contextService = await getService(IWorkspaceContextService);
  return contextService.getWorkspace().folders.map((folder) => ({
    uri: folder.uri.toString(),
    name: folder.name,
  }));
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

let started: Promise<void> | undefined;
/**
 * Why the last attempt failed, kept for {@link workbenchReady}.
 *
 * `started` is cleared on failure so a retry is possible (see {@link initWorkbench}), and without
 * this the consumers that chain off `workbenchReady()` in the meantime would be told
 * "initWorkbench() was never called" - which is the one thing that definitely did happen.
 */
let startFailure: unknown;
/**
 * Separate from {@link startFailure}, for the same reason `ErrorBoundary` keeps `failed` separate
 * from `error`: `throw undefined` is legal JavaScript, and `undefined` is also the natural "nothing
 * is wrong" value. Keying off the error itself would answer "initWorkbench() was never called" for
 * exactly the throws that carry the least information.
 */
let startFailed = false;
/**
 * The library's own lifecycle module, kept once it has been loaded.
 *
 * It answers the only question that decides whether a retry is possible at all - has the service
 * graph been installed - and the answer is needed both inside the `initialize` step and, without an
 * await, from the failure path below. Loading it costs nothing: `@codingame/monaco-vscode-api`
 * imports it itself, so by the time this line runs it is already in the module graph.
 */
let lifecycle: typeof import("@codingame/monaco-vscode-api/lifecycle") | undefined;

/**
 * The steps of {@link initWorkbench} that have already succeeded.
 *
 * A retry has to resume rather than restart, because almost nothing here is idempotent:
 * `initialize()` may be called **once per page** (a second call throws), and
 * `registerCustomProvider` throws *after* services are initialized
 * (`checkServicesNotInitialized`). So a failure in, say, `registerSidebarViews` must not send the
 * retry back through `initialize` - it would replace one error with a more confusing one and the
 * workbench would be unrecoverable for the life of the page.
 *
 * Keyed by name rather than by index so reordering the steps cannot silently change what a retry
 * skips.
 */
const completedSteps = new Set<string>();

/**
 * Run a start step unless it has already succeeded.
 *
 * Exported because it carries the invariant that makes a retry *safe* rather than merely possible -
 * `initialize()` may run at most once per page - and that invariant cannot be observed from the
 * outside: in jsdom the start never gets as far as a step, and in a browser a step that fails after
 * `initialize` is not something a test can provoke. So the mechanism is tested directly.
 */
export async function workbenchStartStep(name: string, run: () => Promise<void>): Promise<void> {
  if (completedSteps.has(name)) return;
  await run();
  completedSteps.add(name);
}

/** Test seam: forget which steps have run, as a fresh page would. */
export function resetWorkbenchStartSteps(): void {
  completedSteps.clear();
}

/**
 * Initialize VS Code services exactly once for this page.
 *
 * `host` is the `.monaco-workbench` element built imperatively in `main.tsx`
 * before React mounts. Passing it is not optional in views mode: with no
 * container `initialize` falls back to `document.body`, which React does not own
 * either but which puts every part outside the element our layout sizes.
 *
 * **A failure is retryable.** The rejected promise used to be cached forever by `started ??=`, and
 * `markWorkbenchStarted()` runs before the first await - so a fatal start left the app claiming a
 * workbench was up while every `workbenchReady()`, every `attachWorkbenchPart` and every
 * `initSessionPanes` rejected: two empty rectangles, no session tab that could ever open, and one
 * console line. Now the promise is dropped on rejection, the steps that did succeed are remembered
 * (see {@link completedSteps}), and the caller can try again.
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

    // Before initialize(), and for a harder reason than the provider below: the tab height is a
    // constant read when a tabs control lays out, so patching it afterwards would leave whichever
    // groups already exist at the old height. See `chrome.ts`.
    await workbenchStartStep("tab-height", () => applyTabHeight());

    /**
     * Any time before the first double-click, so here beside the other chrome fix.
     *
     * A capture-phase listener on the host does not care whether the editor part exists yet - the
     * host is its ancestor either way - so unlike the tab height above, this has no ordering
     * requirement against `initialize()`. It is a step so that a retried start does not stack a
     * second listener on the same element.
     */
    await workbenchStartStep("no-blank-file-guard", async () => {
      installNewFileGuard(host.container);
    });

    // Before initialize(): registerCustomProvider calls
    // checkServicesNotInitialized() and throws afterwards - which is also why this is a step: a
    // retry that reached this line again would throw for a reason that has nothing to do with what
    // actually failed.
    await workbenchStartStep("fs-provider", () => {
      fileProvider = new CadreFileSystemProvider({ resolve: resolveMachine });
      return registerCadreFileSystemProvider(fileProvider);
    });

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
     * real app is usually none: projects arrive after `bootConnect`, and each one
     * adds its roots through `syncWorkspaceRoots`. Seeding still matters for the
     * scenarios page, where the store is already populated before `initialize`.
     *
     * `name` is part of the stored folder (`IRawUriWorkspaceFolder`), and
     * `toWorkspaceFolders` prefers it over the URI's basename - which is what
     * makes `cadre (main)` and `cadre (feat/x)` legible siblings rather than two
     * folders called `cadre` and `cadre-feat-x`.
     */
    await workbenchStartStep("workspace-file", async () => {
      const folders = await desiredFolders();
      await initFile(
        WORKSPACE_CONFIG_URI,
        JSON.stringify({ folders: folders.map(({ uri, name }) => ({ uri: uri.toString(), name })) }),
        { overwrite: true },
      );
    });

    /**
     * The session panes: **started here, before `initialize()`, and awaited far below.**
     *
     * The editor part restores its persisted layout while `initialize()` runs, and a restored
     * session tab whose serializer is not registered yet does not merely arrive late - it arrives
     * as an unknown editor labelled `session-editor`, or not at all. `initSessionPanes` registers
     * that serializer (and, through the two registrations it starts, the markdown and previewer
     * ones) a single microtask into its body, so starting it on this line wins that race *by
     * construction*.
     *
     * It used to be started after `initialize()` had resolved and to win by being quick, which is
     * not the same thing: six of `e2e/workbench.spec.ts`'s restore cases fail the moment the boot
     * it races is a little slower - a loaded CI machine, eight Playwright workers, or simply a few
     * more modules in the graph. Nothing about the fix is speed; the registration is now earlier
     * than the restore rather than usually earlier.
     *
     * It cannot move above `markWorkbenchStarted()`, which is what makes it more than an inert
     * stub. The `catch` marks the rejection handled for the window in which `initialize` may throw
     * before the `await` below has observed it - the await is still what reports the failure, and
     * `initSessionPanes` still drops its own memo so a retry re-registers.
     */
    const sessionPanes = initSessionPanes();
    void sessionPanes.catch(() => undefined);

    /**
     * The one call that may happen **once per page**, and the one step a retry cannot recover.
     *
     * `initialize()` installs the service graph and *then* awaits `startup()`, so a rejection does
     * not tell us which side of that line it happened on. Recording the step on success alone is
     * therefore not enough: an `initialize` that installed the graph and then failed in startup
     * would send a retry back through here, where the library's own guard throws "Services are
     * already initialized" - replacing the real reason with a meaningless one, permanently.
     *
     * So the library's flag is consulted instead of guessing. `servicesInitialized` is set from
     * inside `StandaloneServices.initialize`, i.e. exactly when a second call would start to be
     * illegal, and the failure it produces here says what is true: this page cannot try again, and
     * the reload the failure card offers is the only way out.
     */
    lifecycle ??= await import("@codingame/monaco-vscode-api/lifecycle");
    await workbenchStartStep("initialize", async () => {
      if (lifecycle?.servicesInitialized) {
        throw new Error(
          "the VS Code services were installed by an earlier start that did not finish, "
          + "so this page cannot start the workbench again - reload it",
        );
      }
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
            /**
             * The file icon theme, and the reason editor tabs, quick open and
             * breadcrumbs have file icons at all. monaco-vscode-api leaves this
             * unset, which is *not* the same as VS Code's default: stock VS Code
             * ships `vs-seti` selected, so an unset value renders every one of
             * those as bare text and reads as "our tabs are unstyled" rather
             * than "the icon theme is off".
             *
             * Set here rather than with `setFileIconTheme(id)` on purpose - see
             * `registerFileIconTheme` in `theme.ts` for why the configuration
             * route is the one that cannot lose the registration race.
             */
            "workbench.iconTheme": FILE_ICON_THEME_ID,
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
    });

    await workbenchStartStep("grammars", async () => { await Promise.all(GRAMMARS.map((load) => load())); });
    await workbenchStartStep("themes", registerCadreThemes);
    await workbenchStartStep("file-icon-theme", registerFileIconTheme);
    await workbenchStartStep("persist-on-hide", persistWorkbenchStateOnHide);
    // Not wrapped in `step`: each of these memoizes its own result and each already drops that memo
    // when it fails, so re-entering them on a retry is what *should* happen - the registration they
    // own is the thing that did not happen.
    await registerSidebarViews();
    // The dirty-file badges on the roots' contents, which reach the eye on editor tabs.
    await registerFileDecorations();
    // Started before `initialize()` and only *collected* here: the editor part's layout restore
    // cannot be allowed to race the session serializer, and awaiting it here is what makes a
    // failure to register report itself instead of surfacing later as a tab that will not open.
    await sessionPanes;
    // A start that got all the way here is not a failed one, whatever the previous attempt said.
    startFailed = false;
    startFailure = undefined;
  })().catch((err: unknown) => {
    // `started` held the **rejected** promise, cached by `??=` for the life of the page: every
    // consumer of `workbenchReady()` then rejected forever, both parts stayed empty and no session
    // tab could open, on one console line the user could not reach. Dropping it is what makes the
    // retry in `main.tsx` mean anything; `startFailure` is what keeps the reason honest in the
    // meantime (see {@link workbenchReady}).
    started = undefined;
    startFailed = true;
    startFailure = err;
    // Only when the service graph was never installed. Asked of the library rather than inferred
    // from our own step bookkeeping: `initialize()` installs the graph before it awaits `startup()`,
    // so "our step did not complete" and "there is nothing to talk to" are different questions, and
    // answering the second one wrongly would disable surfaces that in fact work.
    if (!lifecycle?.servicesInitialized) unmarkWorkbenchStarted();
    throw err;
  });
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

let fileProvider: CadreFileSystemProvider | undefined;
/** Publish daemon writes through the same event stream as editor writes. */
export async function notifyImportedFile(machineId: string, path: string): Promise<void> {
  await workbenchReady();
  if (!fileProvider) throw new Error("File provider is not available");
  await fileProvider.notifyCreated(toCadreUri(machineId, path, { windows: machineWindows(machineId, path) }));
}

/**
 * Open a file in the editor part.
 *
 * The way in, now that there is no file tree to browse from (`views.tsx`): the
 * scenarios drive it, the previewer's picker calls it, and it is what the "open
 * this path" affordance in a transcript calls (`components/openFilePath.ts`). The
 * root must already be registered, or the provider refuses the read as
 * `NoPermissions`.
 *
 * `position` is 1-based in both axes, which is what a `file.ts:42:7` written in a
 * transcript means and what VS Code's `selection` wants - so there is no
 * conversion here, and the absence of one is deliberate rather than overlooked. A
 * position with no column lands at the start of the line.
 */
export async function openFileEditor(
  machineId: string,
  path: string,
  position?: { line: number; column?: number },
): Promise<void> {
  await workbenchReady();
  const { getService, IEditorService } = await import("@codingame/monaco-vscode-api");
  const editorService = await getService(IEditorService);
  await editorService.openEditor({
    resource: toCadreUri(machineId, path, { windows: machineWindows(machineId, path) }),
    options: {
      pinned: true,
      ...(position === undefined
        ? {}
        : { selection: { startLineNumber: position.line, startColumn: position.column ?? 1 } }),
    },
  });
}

/**
 * Resolves when the workbench is up.
 *
 * Rejects with **the reason the last attempt failed** when there was one, rather than with "it was
 * never called": between a failed start and a retry, `started` is deliberately empty, and the one
 * thing that is certainly untrue in that window is that nobody called this.
 */
export function workbenchReady(): Promise<void> {
  if (started) return started;
  if (startFailed) return Promise.reject(asError(startFailure));
  return Promise.reject(new Error("initWorkbench() was never called"));
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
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
