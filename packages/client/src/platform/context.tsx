import { createContext, useContext, type ReactNode } from "react";
import { platform } from "./index.js";
import type { Platform } from "./types.js";

const PlatformContext = createContext<Platform>(platform);

export function PlatformProvider({
  children,
  value = platform,
}: {
  children: ReactNode;
  value?: Platform;
}) {
  return <PlatformContext.Provider value={value}>{children}</PlatformContext.Provider>;
}

export function usePlatform(): Platform {
  return useContext(PlatformContext);
}
