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

import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { normalize } from "../fs/sandbox.js";
import { toCadreUri } from "./fsProvider.js";
import { isWorkbenchStarted } from "./host.js";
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
}

/** Test seam: what the commands would resolve right now. */
export function worktreeRootFor(uri: string): WorktreeRootEntry | undefined {
  return worktreesByUri.get(uri);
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
}): WorktreeRootEntry[] {
  const entries: WorktreeRootEntry[] = [];
  // First wins on a duplicate URI, matching `explorerRoots`. Two projects
  // registered at the same directory each enumerate that directory's worktrees,
  // so one root would be *labelled* from one record and, with a last-wins map,
  // **acted on** through the other's `worktreeId`. Merge and discard are not
  // operations to resolve by iteration order.
  const seen = new Set<string>();
  for (const project of [...input.projects].sort(byProject)) {
    for (const worktree of input.worktrees.get(project.projectId) ?? []) {
      const path = normalize(worktree.path);
      if (!path) continue;
      const uri = toCadreUri(project.machineId, path).toString();
      if (seen.has(uri)) continue;
      seen.add(uri);
      entries.push({
        uri,
        worktreeId: worktree.worktreeId,
        ref: worktree.ref,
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
      if (entry?.canDiscard) host?.discard(entry.worktreeId);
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
