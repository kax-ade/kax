/**
 * The worktree actions, on the Explorer root that *is* the worktree.
 *
 * ## Why they moved here
 *
 * Merge and discard used to live in the Projects pane, on a row that named a
 * worktree. That pane is gone (its browsing was duplicated three ways), but the
 * actions are not optional - they are the only way to land or throw away an
 * agent's branch from the GUI. A worktree is now an Explorer root, so the root's
 * context menu is where they belong: the thing you act on and the thing you point
 * at are the same object.
 *
 * ## How a menu item knows which root it is on
 *
 * VS Code's `when` clauses are evaluated against the tree's scoped context key
 * service, which the Explorer fills in per clicked resource
 * (`ResourceContextKey`: `resource`, `resourceScheme`, `explorerResourceIsRoot`,
 * ...). None of those can say "this particular root is a mergeable worktree", so
 * the set is published as a context key holding an **array of URI strings** and
 * matched with the `in` operator - `resource in cadre.mergeableWorktrees`. That
 * is the one mechanism VS Code offers for a per-resource predicate a menu
 * contribution cannot compute itself.
 *
 * The command still resolves the worktree from its own map rather than trusting
 * the menu: a keybinding or the command palette can invoke it with anything, and
 * a merge dispatched at the wrong worktree is not a recoverable mistake.
 */

import { usesWindowsPaths, type ProjectInfo, type WorktreeInfo } from "@cadre/protocol";
import { normalize } from "../fs/sandbox.js";
import { toCadreUri } from "./fsProvider.js";
import { isWorkbenchStarted } from "./host.js";
import type { MachinePathStyles } from "./hostPlatform.js";
import { byProject } from "./roots.js";

/** What a worktree root can be asked to do. Supplied by the app, never imported. */
export interface WorktreeActionHost {
  merge(worktreeId: string): void;
  discard(worktreeId: string): void;
}

let host: WorktreeActionHost | undefined;

/** Install the handlers. Called once at boot by `main.tsx`, and per scenario. */
export function setWorktreeActionHost(next: WorktreeActionHost | undefined): void {
  host = next;
}

/** One worktree, as the Explorer addresses it. */
export interface WorktreeRootEntry {
  /** `cadre://` URI string of the root, exactly as the workspace folder holds it. */
  uri: string;
  worktreeId: string;
  ref: string;
  /**
   * The checkout directory, for a confirmation that has to name what it is about to remove.
   *
   * The `ref` alone does not identify it: `main` and `develop` occur in every project, the Explorer
   * labels roots `project (ref)`, and the whole point of the prompt is that the reader may have
   * right-clicked one row off. This is also literally the thing a discard deletes.
   */
  path: string;
  /** The project's VCS says merging means something here. */
  canMerge: boolean;
  /** Never the primary checkout: discarding the project's own directory is not a worktree action. */
  canDiscard: boolean;
}

const MERGEABLE_KEY = "cadre.mergeableWorktrees";
const DISCARDABLE_KEY = "cadre.discardableWorktrees";

const MERGE_COMMAND = "cadre.worktree.merge";
const DISCARD_COMMAND = "cadre.worktree.discard";

/** The live map the commands resolve through, keyed by URI string. */
let worktreesByUri = new Map<string, WorktreeRootEntry>();

interface ArrayContextKey {
  set(value: string[]): void;
}
let mergeableKey: ArrayContextKey | undefined;
let discardableKey: ArrayContextKey | undefined;

/**
 * Publish the worktree roots.
 *
 * Idempotent and cheap: called from the same store subscription that reconciles
 * the roots, so the menu can never offer an action for a worktree that is no
 * longer on screen.
 */
export function setWorktreeRoots(entries: readonly WorktreeRootEntry[]): void {
  worktreesByUri = new Map(entries.map((entry) => [entry.uri, entry]));
  mergeableKey?.set(entries.filter((entry) => entry.canMerge).map((entry) => entry.uri));
  discardableKey?.set(entries.filter((entry) => entry.canDiscard).map((entry) => entry.uri));
  /**
   * An unanswered prompt for a root that is no longer there is withdrawn.
   *
   * The prompt holds a `worktreeId`, and that id means something only to the daemon it came from -
   * so a **context switch** with the dialog open (it is modal to the app, but a keybinding, a
   * `disconnectContext` or a workspace click that landed first can still move the window) would
   * otherwise let a confirmation dispatch that id at a different machine's daemon. The same guard
   * covers the ordinary cases: the project was removed, or somebody else discarded the worktree
   * while the reader was reading about it.
   *
   * Called from here rather than from a store subscription because this **is** the store
   * subscription's output: `main.tsx` and the scenario page both publish the roots on every update,
   * so the set the menu can act on and the set a pending prompt is checked against cannot drift.
   */
  if (pendingDiscard && !worktreesByUri.has(pendingDiscard.uri)) pendingDiscard.cancel();
}

/** Test seam: what the commands would resolve right now. */
export function worktreeRootFor(uri: string): WorktreeRootEntry | undefined {
  return worktreesByUri.get(uri);
}

/**
 * ## Discard asks first
 *
 * "Discard worktree" is a destructive command dispatched from a context menu with no dialog in front
 * of it: one mis-aimed right-click plus one click and an agent's branch checkout is gone, with no
 * confirmation, no undo and - until this change - no report if the command was dropped or refused.
 * The mitigation worth *saying* rather than relying on is that plain `git worktree remove` refuses a
 * dirty tree, so uncommitted work survives; what does not survive is the checkout itself and any
 * branch the discard is asked to take with it.
 *
 * Merge deliberately gets no prompt. It is a normal, reversible VCS operation with its own refusal
 * path (a conflict is reported, not applied), and a confirmation on every action is a confirmation
 * nobody reads.
 *
 * ### Why a module-level request rather than a dialog here
 *
 * This module is registered into VS Code's `CommandsRegistry` and is deliberately free of React - it
 * is imported from `main.tsx` at boot, before anything is rendered. So the command *publishes* the
 * request and a React surface renders it, exactly the shape `problems.ts` uses for the same reason.
 */
export interface PendingWorktreeDiscard {
  worktreeId: string;
  /** `cadre://` URI of the root this was raised on. What {@link setWorktreeRoots} re-checks it against. */
  uri: string;
  /** The branch or ref the worktree is checked out at - the first thing the prompt names. */
  ref: string;
  /** The checkout directory, which is what the discard removes and what identifies it unambiguously. */
  path: string;
  /** Dispatch the discard. Idempotent: a second call after either answer does nothing. */
  confirm(): void;
  /** Walk away. Idempotent for the same reason. */
  cancel(): void;
}

let pendingDiscard: PendingWorktreeDiscard | undefined;
const discardListeners = new Set<() => void>();

function notifyDiscard(): void {
  for (const listener of [...discardListeners]) listener();
}

/** The confirmation waiting to be answered, or nothing. Read by `WorktreeDiscardConfirm`. */
export function pendingWorktreeDiscard(): PendingWorktreeDiscard | undefined {
  return pendingDiscard;
}

export function subscribeToWorktreeDiscard(listener: () => void): () => void {
  discardListeners.add(listener);
  return () => discardListeners.delete(listener);
}

/**
 * Ask before discarding.
 *
 * A second request replaces the first rather than queueing: the prompts are modal and identical in
 * shape, so two of them stacked would ask about a worktree the reader can no longer see, and the one
 * they answered would not be the one they were looking at. The superseded request is simply dropped -
 * never confirmed - because nobody agreed to it.
 */
export function requestWorktreeDiscard(entry: WorktreeRootEntry): void {
  let settled = false;
  const settle = (): boolean => {
    // Guards both the double-click and the stale handle a superseded prompt leaves behind.
    if (settled || pendingDiscard !== request) return false;
    settled = true;
    pendingDiscard = undefined;
    notifyDiscard();
    return true;
  };
  const request: PendingWorktreeDiscard = {
    worktreeId: entry.worktreeId,
    uri: entry.uri,
    ref: entry.ref,
    path: entry.path,
    confirm() {
      if (settle()) host?.discard(entry.worktreeId);
    },
    cancel() {
      settle();
    },
  };
  pendingDiscard = request;
  notifyDiscard();
}

/** Test seam: forget an unanswered prompt, as a fresh page would. */
export function resetWorktreeDiscard(): void {
  if (!pendingDiscard) return;
  pendingDiscard = undefined;
  notifyDiscard();
}

/**
 * Turn the store's projects and worktrees into the actionable set.
 *
 * Shared by the app and the scenario page so both offer exactly the same menu -
 * a screenshot of an action the app would not show is worse than no screenshot.
 *
 * The two predicates are the retired Projects pane's, unchanged: merge wherever
 * the VCS says merging means something, discard on anything but the primary
 * checkout, which `WorktreeManager.remove` rejects outright.
 */
export function worktreeRootEntries(input: {
  projects: Iterable<ProjectInfo>;
  worktrees: ReadonlyMap<string, readonly WorktreeInfo[]>;
  /**
   * How each machine spells its paths, so these URIs are the ones the Explorer actually shows.
   * The menu is matched with `resource in cadre.mergeableWorktrees`, an exact string comparison
   * against a URI VS Code got from the tree - so a URI built by a different rule than
   * `explorerRoots` used offers the action on nothing at all.
   */
  pathStyles?: MachinePathStyles;
}): WorktreeRootEntry[] {
  const entries: WorktreeRootEntry[] = [];
  // First wins on a duplicate URI, matching `explorerRoots`. Two projects
  // registered at the same directory each enumerate that directory's worktrees,
  // so one root would be *labelled* from one record and, with a last-wins map,
  // **acted on** through the other's `worktreeId`. Merge and discard are not
  // operations to resolve by iteration order.
  const seen = new Set<string>();
  const styleFor = input.pathStyles ?? (() => undefined);
  for (const project of [...input.projects].sort(byProject)) {
    const style = styleFor(project.machineId);
    for (const worktree of input.worktrees.get(project.projectId) ?? []) {
      const path = normalize(worktree.path);
      if (!path) continue;
      // The path that is actually converted decides the fallback, not the project's - a worktree
      // lives outside the project directory, so it is the one whose shape is the evidence here.
      const uri = toCadreUri(project.machineId, path, { windows: usesWindowsPaths(style, path) }).toString();
      if (seen.has(uri)) continue;
      seen.add(uri);
      entries.push({
        uri,
        worktreeId: worktree.worktreeId,
        ref: worktree.ref,
        path,
        canMerge: project.vcs.capabilities.merge,
        canDiscard: !worktree.isPrimary,
      });
    }
  }
  return entries;
}

let registered: Promise<void> | undefined;

/**
 * Register the commands and their Explorer context-menu items. After
 * `initialize()`, like every other contribution.
 *
 * The VS Code imports are dynamic for the same reason as in `services.ts`: those
 * packages ship CSS only Vite's `?inline` plugin can load, and keeping them lazy
 * is what keeps this module reachable from a jsdom test.
 */
export function registerExplorerActions(): Promise<void> {
  registered ??= (async () => {
    if (!isWorkbenchStarted()) return;
    const [{ getService, IContextKeyService }, { MenuRegistry, MenuId }, { CommandsRegistry }, { ContextKeyExpr }] =
      await Promise.all([
        import("@codingame/monaco-vscode-api"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"),
        import("@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey"),
      ]);

    const contextKeys = (await getService(IContextKeyService)) as unknown as {
      createKey(key: string, value: string[]): ArrayContextKey;
    };
    mergeableKey = contextKeys.createKey(MERGEABLE_KEY, []);
    discardableKey = contextKeys.createKey(DISCARDABLE_KEY, []);
    // Whatever was published before the services existed is applied now, so a
    // store that settled during boot is not silently dropped.
    setWorktreeRoots([...worktreesByUri.values()]);

    CommandsRegistry.registerCommand(MERGE_COMMAND, (_accessor: unknown, resource?: unknown) => {
      const entry = resolve(resource);
      if (entry?.canMerge) host?.merge(entry.worktreeId);
    });
    CommandsRegistry.registerCommand(DISCARD_COMMAND, (_accessor: unknown, resource?: unknown) => {
      const entry = resolve(resource);
      // Never straight to `host.discard` - see `requestWorktreeDiscard`. The command still resolves
      // the worktree itself and still checks `canDiscard`, so what the prompt names is what a
      // confirmation would act on.
      if (entry?.canDiscard) requestWorktreeDiscard(entry);
    });

    // Its own group, so the two land together above VS Code's workspace items
    // rather than interleaved with New File / Rename / Delete.
    MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
      group: "1_cadre",
      order: 10,
      command: { id: MERGE_COMMAND, title: "Merge worktree" },
      when: ContextKeyExpr.in("resource", MERGEABLE_KEY),
    });
    MenuRegistry.appendMenuItem(MenuId.ExplorerContext, {
      group: "1_cadre",
      order: 20,
      command: { id: DISCARD_COMMAND, title: "Discard worktree" },
      when: ContextKeyExpr.in("resource", DISCARDABLE_KEY),
    });
  })().catch((err: unknown) => {
    // Not cached - see `panes.tsx` for the same guard and the same reason: a `??=` that holds a
    // rejection makes the failure permanent for the page, which is what makes a retry pointless.
    registered = undefined;
    throw err;
  });
  return registered;
}

/**
 * The URI a command was invoked with, whatever shape it arrived in.
 *
 * The Explorer forwards `stat.resource` (a `URI`); the command palette forwards
 * nothing. Anything that does not resolve to a known worktree root is dropped
 * rather than guessed at.
 */
function resolve(resource: unknown): WorktreeRootEntry | undefined {
  if (!resource) return undefined;
  const key = typeof resource === "string" ? resource : String(resource);
  return worktreesByUri.get(key);
}
