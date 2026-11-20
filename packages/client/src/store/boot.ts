import type { StoreApi } from "zustand/vanilla";
import type { Platform } from "../platform/types.js";
import { selectRemoteFeatures, selectScopeForServer } from "./context.js";
import type { Controller } from "./controller.js";
import type { SessionState } from "./store.js";

/**
 * Boot ran once already. Module-level (not a React ref) because `bootConnect` is called from
 * `src/main.tsx`, outside React: `StrictMode` double-invokes effects, and since `switchContext`
 * begins with `await disconnectEngine()` two runs would interleave into a connect/disconnect race.
 */
let started = false;

/**
 * Restore the last context and connect it (§4.5). Deterministic resolution order:
 *
 * 1. a `lastContextId` naming a persisted server -> that scope, plus its pinned workspace if one
 *    exists (undefined is legal: the sidebar falls back to `org.workspaces[0]`);
 * 2. otherwise, if the target has a local daemon -> the local context. An unresolvable
 *    `lastContextId` (a server left since, or one stored as a relay url that no longer
 *    resolves) is treated as absent and lands here;
 * 3. otherwise, the first joined server (the web path);
 * 4. otherwise, connect nothing - the web target then shows the login overlay, and the desktop
 *    target has no daemon to dial.
 *
 * With remote features switched off (Settings › Experiments, the desktop default) step 1 is skipped,
 * so a window last left on a server opens on this machine instead of on a place it no longer shows.
 *
 * Every branch routes through `controller.switchContext`, which already handles context
 * bootstrapping and transport selection.
 */
export async function bootConnect(
  store: StoreApi<SessionState>,
  controller: Controller,
  platform: Pick<Platform, "hasLocalDaemon">,
): Promise<void> {
  if (started) return;
  started = true;

  const state = store.getState();
  const { lastContextId, servers } = state;

  // The same resolution the server switcher uses, deliberately: restoring a context and switching
  // to one are the same act, and two copies of "which workspace does this server open on" would
  // drift into a restore that lands somewhere the menu would never take you.
  const remote = selectRemoteFeatures(state, platform);
  if (remote && servers.length > 0) void controller.preloadRelayWorkspaces?.();
  const wanted = remote && lastContextId && lastContextId !== "local"
    ? selectScopeForServer(state, lastContextId)
    : undefined;
  if (wanted) {
    await controller.switchContext(wanted);
    return;
  }

  if (platform.hasLocalDaemon) {
    await controller.switchContext({ contextId: "local" });
    return;
  }

  const fallback = servers[0];
  if (fallback) {
    await controller.switchContext({ contextId: fallback.serverId });
  }
}
