import { usePlatform } from "../platform/context.js";
import { useSessionState } from "../react/context.js";
import { selectRemoteFeatures } from "../store/context.js";

/** See {@link selectRemoteFeatures}: the one gate every remote surface of the desktop app reads. */
export function useRemoteFeatures(): boolean {
  const { hasLocalDaemon } = usePlatform();
  return useSessionState((s) => selectRemoteFeatures(s, { hasLocalDaemon }));
}

/**
 * Whether what happens on this machine can reach a workspace - so whether a warning that says so is
 * true. Remote workspaces on, or the engine already enrolled with a relay: switching the experiment
 * off hides the way in but leaves an enrolment made earlier running, and a machine shared before
 * still is. A warning gated on the switch alone would go quiet while the sharing it warns about went on.
 */
export function useMachineMayBeShared(): boolean {
  const remote = useRemoteFeatures();
  const enrolled = useSessionState((s) => (s.daemonBindings?.length ?? 0) > 0);
  return remote || enrolled;
}
