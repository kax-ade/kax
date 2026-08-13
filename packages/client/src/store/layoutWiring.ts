/**
 * Composition root for the layout layer: binds the pure switcher
 * (`layoutSwitch.ts`) to the live workbench (`panes.tsx`), the store, the local
 * buckets and - for a relay context whose account carries a usk - the roaming
 * client. Everything effectful is injectable so the binding itself is testable.
 *
 * ## Lineage invariant, held by construction
 *
 * A bucket's `baseUpdatedAt` never exceeds the roaming cache's `updatedAt` for
 * the same key. A bucket only ever takes a base from `resolveLayout`, whose
 * remote input *is* the cache (prefetch runs before any resolve, and
 * `awaitFirstFetch` bounds the wait), and a push-ack refreshes the cache to the
 * acked stamp before any later resolve can copy that stamp into a bucket
 * (`layoutRoaming.ts`, the ack comment). `layoutWiring.test.ts` pins this with
 * a switch -> push-ack -> switch-back round trip.
 */
import type { StoreApi } from "zustand/vanilla";
import { relayAuthenticate } from "@cadre/transport/client";
import {
  captureWorkbenchLayout,
  closeAllWorkbenchEditors,
  restoreWorkbenchLayout,
  saveAllWorkbenchEditors,
  workbenchHasDirtyEditors,
} from "../workbench/panes.js";
import { NO_PROJECT_KEY, ORG_PROJECT_PREFIX } from "../components/session-list.js";
import { createLayoutSwitcher, type RoamingDeps } from "./layoutSwitch.js";
import { createLayoutRoaming, type LayoutRoaming } from "./layoutRoaming.js";
import { loadLayoutBucket, saveLayoutBucket } from "./layoutBuckets.js";
import type { PersistedRelayAccount } from "./context.js";
import type { SessionState } from "./store.js";

/** The workbench + storage seams, injectable so a unit test can drive the binding with fakes. */
export interface LayoutWiringEffects {
  capture: typeof captureWorkbenchLayout;
  restore: typeof restoreWorkbenchLayout;
  closeAll: typeof closeAllWorkbenchEditors;
  hasDirty: typeof workbenchHasDirtyEditors;
  saveAll: typeof saveAllWorkbenchEditors;
  loadBucket: typeof loadLayoutBucket;
  saveBucket: typeof saveLayoutBucket;
}

const WORKBENCH_EFFECTS: LayoutWiringEffects = {
  capture: captureWorkbenchLayout,
  restore: restoreWorkbenchLayout,
  closeAll: closeAllWorkbenchEditors,
  hasDirty: workbenchHasDirtyEditors,
  saveAll: saveAllWorkbenchEditors,
  loadBucket: loadLayoutBucket,
  saveBucket: saveLayoutBucket,
};

export interface ContextLayoutWiring {
  switchTo(nextKey: string): Promise<void>;
  /**
   * (Re-)arm roaming for the active workspace and prefetch its projects' blobs.
   *
   * The controller calls this on every relay (re)connect **and** after each
   * org-tree refresh - not just once. A key whose first prefetch failed (or
   * never ran) keeps the upload gate closed and stalls every switch to it on
   * the full `awaitFirstFetch` bound, so the gate must be re-armed whenever
   * fresh authority may be available (`layoutRoaming.ts`, the gate comment).
   * A no-op for a local context, an account without a usk, or while this
   * wiring's context is not the active one.
   */
  refreshRoaming(): void;
}

export interface WireContextLayoutOptions {
  effects?: LayoutWiringEffects;
  fetchImpl?: typeof fetch;
  createRoaming?: typeof createLayoutRoaming;
  /** Mint a relay bearer. Defaults to the same `relayAuthenticate` every org fetch uses. */
  authenticate?: (account: PersistedRelayAccount, fetchImpl: typeof fetch) => Promise<string>;
}

/** Which org project keys a workspace's layouts live under (`org:<projectId>`, spec §4). */
function orgLayoutKeys(state: SessionState, workspaceId: string): string[] {
  const workspace = state.org?.workspaces.find((candidate) => candidate.workspaceId === workspaceId);
  return (workspace?.projects ?? []).map((project) => `${ORG_PROJECT_PREFIX}${project.projectId}`);
}

/**
 * Wire the layout switcher for one context and install it as the store's
 * `projectSwitcher`. Constructed **once per context activation**: `initialKey`
 * seeds the switcher's private live-key ledger from the store's
 * `activeProjectKey` at construction time, and the switcher must never be
 * reconstructed mid-flight - a fresh ledger would forget which project's
 * layout is actually live and capture it into the wrong bucket.
 */
export function wireContextLayout(
  store: StoreApi<SessionState>,
  contextId: string,
  options: WireContextLayoutOptions = {},
): ContextLayoutWiring {
  const effects = options.effects ?? WORKBENCH_EFFECTS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const createRoaming = options.createRoaming ?? createLayoutRoaming;
  const authenticate = options.authenticate
    ?? ((account: PersistedRelayAccount, f: typeof fetch) =>
      relayAuthenticate(account.relayUrl, account.publicKey, account.secretKey, f));

  const account = store.getState().relayAccounts.find((candidate) => candidate.relayUrl === contextId);
  const isRelay = store.getState().contexts.get(contextId)?.kind === "relay";
  // Spec §5: no usk -> layouts stay local-only. The switcher then carries no roaming at all.
  const usk = isRelay ? account?.usk : undefined;

  /**
   * The roaming instance, created by {@link ContextLayoutWiring.refreshRoaming}
   * once the workspace is knowable - which can be later than construction: a
   * relay scope restored without a pinned workspace only resolves one when the
   * org tree arrives. The switcher's deps therefore delegate to whichever
   * instance is current; before one exists they behave as "no remote known"
   * (no wait, no cache hit) and `push` is a no-op, which is exactly the closed
   * upload gate the spec wants before a first authoritative fetch.
   */
  let roaming: LayoutRoaming | undefined;
  let roamingWorkspaceId: string | undefined;

  const roamingDeps: RoamingDeps | undefined = usk === undefined || account === undefined
    ? undefined
    : {
        resolveRemote: (projectKey) => roaming?.resolveRemote(projectKey),
        awaitFirstFetch: (projectKey, timeoutMs) =>
          roaming?.awaitFirstFetch(projectKey, timeoutMs) ?? Promise.resolve(),
        push: (projectKey, bucket) => roaming?.push(projectKey, bucket),
      };

  const switcher = createLayoutSwitcher({
    capture: () => effects.capture(),
    restore: (snapshot) =>
      effects.restore(snapshot, {
        // Answered by the store - the layout layer has no roster (spec §6.5).
        canShowSession: (sessionId) => store.getState().sessions.has(sessionId),
        // Reachable = the roster says online AND this client's own pool has no standing dial
        // failure: the registry can call a machine online while our every dial into it fails
        // (see SessionState.machineDialFailures). Either way the tab goes latent, never lost.
        canShowFile: (machineId) => {
          const state = store.getState();
          return state.machines.get(machineId)?.online === true && !state.machineDialFailures.has(machineId);
        },
      }),
    closeAll: () => effects.closeAll(),
    hasDirty: () => effects.hasDirty(),
    saveAll: () => effects.saveAll(),
    confirmDirty: () => store.getState().requestDirtyConfirm(),
    loadBucket: (projectKey) => effects.loadBucket(contextId, projectKey),
    saveBucket: (projectKey, bucket) => effects.saveBucket(contextId, projectKey, bucket),
    roaming: roamingDeps,
    notifyRestoreLoss: (latentCount, degradedFlat) => {
      const tabs = latentCount === 1 ? "1 tab" : `${latentCount} tabs`;
      store.getState().setLayoutNotice(
        degradedFlat
          ? latentCount > 0
            ? `Layout restored without its splits; ${tabs} could not be reopened`
            : "Layout restored without its splits"
          : `${tabs} could not be reopened and will return when their source is back`,
      );
    },
    applyActiveKey: (projectKey) => store.getState().setActiveProjectKey(projectKey),
  }, store.getState().activeProjectKey ?? NO_PROJECT_KEY);

  function refreshRoaming(): void {
    if (usk === undefined || account === undefined) return;
    const state = store.getState();
    // Addressed to this wiring's context: after a context switch the store's active scope (and
    // its `org` projection) describe another wiring's context, not this one.
    if (state.active.contextId !== contextId) return;
    // The scope's pinned workspace when there is one; the sidebar's own fallback otherwise
    // (`boot.ts`: an unpinned relay scope leaves the choice to `org.workspaces[0]`).
    const workspaceId = state.active.workspaceId ?? state.org?.workspaces[0]?.workspaceId;
    if (workspaceId === undefined) return;
    if (roaming === undefined || roamingWorkspaceId !== workspaceId) {
      roaming = createRoaming({
        relayUrl: account.relayUrl,
        // Per-request token minted by the same relay auth machinery every org fetch uses
        // (`relay/org.ts` -> `relayAuthenticate`); a static token would die at the JWT TTL.
        getToken: () => authenticate(account, fetchImpl),
        workspaceId,
        usk,
        fetchFn: fetchImpl,
      });
      roamingWorkspaceId = workspaceId;
    }
    const keys = orgLayoutKeys(state, workspaceId);
    if (keys.length > 0) void roaming.prefetch(keys);
  }

  store.getState().setProjectSwitcher(switcher);
  return { switchTo: (nextKey) => switcher.switchTo(nextKey), refreshRoaming };
}
