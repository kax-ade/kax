import { createContext, useContext, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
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
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useController(): Controller {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return ctx.controller;
}

export function useSessionState<T>(selector: (s: SessionState) => T): T {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("AppProvider missing");
  return useSyncExternalStore(ctx.store.subscribe, () => selector(ctx.store.getState()));
}
