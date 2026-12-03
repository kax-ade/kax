import { memo, useSyncExternalStore, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { ErrorBoundary } from "../components/ErrorBoundary.js";

/**
 * One React tree, many VS Code-owned DOM nodes.
 *
 * Both surfaces this cutover adds - the custom sidebar views (`views.tsx`) and the
 * session editor panes (`panes.ts`) - hand us a bare `HTMLElement` created and
 * owned by VS Code, and want React inside it. `createPortal` is the right tool
 * and the reason is worth stating correctly, because the obvious justification is
 * backwards: React context *does* cross a portal boundary. The portal stays in the
 * React tree (so `AppProvider`, `PlatformProvider` and `LocalDaemonProvider` all
 * apply) while its DOM lands wherever we point it. The rejected alternative is a
 * second `createRoot` per pane with every provider re-supplied - duplicated wiring
 * and two roots driving one zustand store.
 *
 * This module is the registry between the two: VS Code-side code calls
 * {@link addPortal} from a `renderBody`/`createEditor` callback, and a single
 * {@link PortalOutlet} inside `AppShell` renders whatever is registered.
 *
 * **Deliberately free of any VS Code import.** It is reachable from jsdom unit
 * tests, which must never pull in the service graph.
 */

export interface PortalEntry {
  readonly key: string;
  readonly element: HTMLElement;
  readonly node: ReactNode;
}

export interface PortalHandle {
  readonly key: string;
  /** Retarget this host at different content, e.g. a pane reused for another session. */
  update(node: ReactNode): void;
  /**
   * Remove the portal. **Synchronous by contract**: callers unregister *before*
   * the host node is detached, otherwise React keeps a subtree mounted into DOM
   * that is no longer in the document and its effects keep running.
   */
  dispose(): void;
}

let entries: readonly PortalEntry[] = [];
const listeners = new Set<() => void>();
let nextKey = 1;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Flush the re-render before returning.
 *
 * React schedules a `useSyncExternalStore` change; the host node is removed by VS
 * Code the instant `dispose()` returns. Between those two points React would be
 * holding a subtree mounted into a **detached** node, running its effects against
 * DOM nobody can see - the exact failure the pane lifecycle has to avoid. So
 * every mutation here commits synchronously.
 *
 * `flushSync` is a no-op-with-a-warning if React is already rendering. That
 * cannot happen on the dispose path (VS Code calls it, not React), and the
 * fallback - a scheduled render - is what we would have had anyway.
 */
function emit(): void {
  try {
    flushSync(notify);
  } catch {
    notify();
  }
}

export function addPortal(element: HTMLElement, node: ReactNode): PortalHandle {
  const key = `portal-${nextKey++}`;
  entries = [...entries, { key, element, node }];
  emit();
  let disposed = false;
  return {
    key,
    update(next) {
      if (disposed) return;
      entries = entries.map((entry) => (entry.key === key ? { ...entry, node: next } : entry));
      emit();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      entries = entries.filter((entry) => entry.key !== key);
      emit();
    },
  };
}

/** At most one portal into `element`, shown and hidden as its owner's state changes. */
export interface PortalSlot {
  /** Show `node`; `false` when a call made while this one committed overtook it. */
  show(node: ReactNode): boolean;
  hide(): void;
}

/**
 * {@link addPortal} for a host that holds one thing or nothing, safe to call **re-entrantly**.
 *
 * A portal commits synchronously (`emit`), so an effect in that render can call back into the
 * owner before `addPortal` has returned. A naive `slot = slot ?? addPortal(...)` then adds a second
 * portal inside the first and stores the outer one over it; the inner portal is left mounted with no
 * handle anything can dispose. Here whatever ran inside the commit is the later answer and wins,
 * and `hide` forgets its handle before disposing it so a `show` inside that dispose starts afresh.
 */
export function createPortalSlot(element: HTMLElement): PortalSlot {
  let portal: PortalHandle | undefined;
  let generation = 0;
  return {
    show(node) {
      const mine = ++generation;
      if (portal) {
        // An update commits synchronously too, so a `hide` can overtake it just as it can a creation.
        portal.update(node);
        return generation === mine;
      }
      const added = addPortal(element, node);
      if (generation !== mine) {
        added.dispose();
        return false;
      }
      portal = added;
      return true;
    },
    hide() {
      generation++;
      const shown = portal;
      portal = undefined;
      shown?.dispose();
    },
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): readonly PortalEntry[] {
  return entries;
}

/** Every registered portal host, re-rendered whenever the set changes. */
export function usePortals(): readonly PortalEntry[] {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

const PortalHost = memo(function PortalHost({ node }: { node: ReactNode }) {
  return <ErrorBoundary label="this panel">{node}</ErrorBoundary>;
});

/**
 * Renders every registered portal. Mount exactly one of these, inside the
 * providers - that placement is what makes context available to a pane whose DOM
 * lives inside VS Code's editor part.
 */
export function PortalOutlet() {
  const hosts = usePortals();
  return (
    <>
      {hosts.map((host) =>
        /**
         * One boundary per portal, and this is the placement that matters.
         *
         * A portal's DOM lands inside a VS Code-owned node, but its *React* subtree is a child of
         * this outlet, which is a child of `AppShell`, which is the root's only child. So an
         * uncaught throw in one transcript unmounts the entire application - including the
         * `WorkbenchPart` wrappers, which takes VS Code's sidebar and editor part out of the
         * document with it. Wrapping here means a pane that cannot render loses itself and nothing
         * else: the other tabs, the file tree and the chat list are untouched.
         *
         * Inside `createPortal`, not around it: a boundary outside would render its fallback into
         * *this* outlet - which draws nothing of its own - so the message would land in the shell's
         * layout instead of in the pane whose content failed.
         */
        createPortal(<PortalHost node={host.node} />, host.element, host.key),
      )}
    </>
  );
}

/** Test seam. */
export function resetPortalsForTests(): void {
  entries = [];
  listeners.clear();
}
