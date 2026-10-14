import { usePlatform } from "../platform/context.js";
import { useSessionState } from "../react/context.js";
import { selectRemoteFeatures } from "../store/context.js";

/** See {@link selectRemoteFeatures}: the one gate every remote surface of the desktop app reads. */
export function useRemoteFeatures(): boolean {
  const { hasLocalDaemon } = usePlatform();
  return useSessionState((s) => selectRemoteFeatures(s, { hasLocalDaemon }));
}
