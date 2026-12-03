import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";
import type { Controller } from "../store/controller.js";

interface AppContextValue {
  store: StoreApi<SessionState>;
  controller: Controller;
}

const AppContext = createContext<AppContextValue | undefined>(undefined);

export function AppProvider({
  value,
  children,
}: {
  value: AppContextValue;
  children: ReactNode;
}) {
  // Stabilize on the underlying store and controller identities so a parent passing an inline
  // `{ store, controller }` object cannot invalidate every `useSessionState`/`useController`
  // subscriber and bypass `React.memo` across the entire app on unrelated shell re-renders.
  const stable = useMemo(
    () => ({ store: value.store, controller: value.controller }),
    [value.store, value.controller],
  );
  return <AppContext.Provider value={stable}>{children}</AppContext.Provider>;
}

export function useController(): Controller {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return ctx.controller;
}

export function useSessionState<T>(selector: (s: SessionState) => T): T {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return useStore(ctx.store, selector);
}

export function useStoreApi(): StoreApi<SessionState> {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return ctx.store;
}

/**
 * The store when the tree has one, `undefined` when it does not — for a component that renders
 * either side of the app shell.
 *
 * **Not a softening of the contract above.** The three accessors that throw are for components that
 * cannot do their job without a store, and a missing provider there is a wiring bug that should be
 * loud. This pair is for the opposite case: a presentation component whose *persistence* is optional
 * and whose rendering is not. The transcript is that — `ReadOnlyTranscript` is what the archive
 * reader mounts, its own unit tests mount it with no shell at all, and remembering which rounds are
 * folded is a nicety that must not be the reason the thing refuses to draw.
 *
 * `Markdown.tsx` records the same precedent for `usePlatform()`, and for the same reason: "works in
 * `ReadOnlyTranscript`" is a property worth keeping.
 */
export function useOptionalStoreApi(): StoreApi<SessionState> | undefined {
  return useContext(AppContext)?.store;
}

/**
 * The controller when the tree has one, `undefined` when it does not — the same split, and the same
 * reason, as {@link useOptionalStoreApi} above: an *optional* call that enriches a surface which
 * must draw without it.
 *
 * `FileLinkProvider` is the caller. It asks the controller for the session machine's `fs.roots`, to
 * learn a home directory for `~`-prefixed paths — and a transcript with no app shell above it (the
 * archive reader's, a unit test's) has no controller to ask, which must leave the link rendering
 * normally rather than take the message down with it.
 */
export function useOptionalController(): Controller | undefined {
  return useContext(AppContext)?.controller;
}

/** A subscribe that never notifies, for the no-store path. Module-level so its identity is stable. */
const NEVER_NOTIFIES = () => () => {};

/**
 * Read one value out of the store, or `fallback` when there is no store.
 *
 * `useSyncExternalStore` rather than zustand's `useStore`, because the latter cannot be called
 * conditionally and there is no store to hand it. Both paths call this hook unconditionally, which is
 * what keeps the hook order stable across a component that gains or loses a provider.
 *
 * **The selector must return a primitive**, as the ones in `parts.tsx` do and for the same reason:
 * the snapshot is compared with `Object.is`, so a selector building an object would report a change
 * on every render and loop.
 */
export function useOptionalSessionState<T>(selector: (s: SessionState) => T, fallback: T): T {
  const store = useOptionalStoreApi();
  return useSyncExternalStore(
    store ? store.subscribe : NEVER_NOTIFIES,
    store ? () => selector(store.getState()) : () => fallback,
  );
}
