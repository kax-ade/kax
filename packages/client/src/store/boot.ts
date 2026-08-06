import type { StoreApi } from "zustand/vanilla";
import type { Platform } from "../platform/types.js";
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
 * 1. a `lastContextId` naming a relay with a persisted account -> that scope, plus its pinned
 *    workspace if one exists (undefined is legal: the sidebar falls back to `org.workspaces[0]`);
 * 2. otherwise, if the target has a local daemon -> the local context. An unresolvable
 *    `lastContextId` (a relay whose account was purged) is treated as absent and lands here;
 * 3. otherwise, the first relay account (the web path);
 * 4. otherwise, connect nothing - the web target then shows the login overlay, and the desktop
 *    target has no daemon to dial.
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

  const { lastContextId, relayAccounts, pinnedWorkspaces } = store.getState();

  const wantedRelay = lastContextId && lastContextId !== "local"
    ? relayAccounts.find((account) => account.relayUrl === lastContextId)
    : undefined;
  if (wantedRelay) {
    const workspaceId = pinnedWorkspaces.find((pin) => pin.relayUrl === wantedRelay.relayUrl)?.workspaceId;
    await controller.switchContext(
      workspaceId === undefined
        ? { contextId: wantedRelay.relayUrl }
        : { contextId: wantedRelay.relayUrl, workspaceId },
    );
    return;
  }

  if (platform.hasLocalDaemon) {
    await controller.switchContext({ contextId: "local" });
    return;
  }

  const fallback = relayAccounts[0];
  if (fallback) {
    await controller.switchContext({ contextId: fallback.relayUrl });
  }
}
