/**
 * The serialized project-switch flow (spec §6): capture -> close -> restore,
 * one at a time, with capture suppressed while a restore is in flight. Every
 * effect is dependency-injected, so this file owns only ordering, lineage and
 * the gate hand-offs — and every race interleaving can be driven from tests.
 */
import {
  addLatent,
  emptySnapshot,
  mergeLatent,
  type LayoutSnapshot,
  type TabRecord,
} from "../workbench/layoutSnapshot.js";
import { resolveLayout, type LayoutBucket, type RemoteLayoutEntry } from "./layoutBuckets.js";

export interface RoamingDeps {
  /** Cached remote entry; `undefined` = none known (absent or not yet fetched). */
  resolveRemote(projectKey: string): RemoteLayoutEntry | undefined;
  /** Resolves when the first fetch for this key settles, or after `timeoutMs`. */
  awaitFirstFetch(projectKey: string, timeoutMs: number): Promise<void>;
  /** Encrypt + PUT; internally refuses while the upload gate is closed (spec §6.1). */
  push(projectKey: string, bucket: LayoutBucket): void;
}

export interface SwitchDeps {
  /**
   * `"empty"` = nothing to capture (no groups yet) — the switch proceeds
   * without saving. `"failed"` = there WAS an arrangement but it could not be
   * serialized — the switch must abort, because tearing down an unsaved
   * arrangement destroys the only copy.
   */
  capture(): Promise<LayoutSnapshot | "empty" | "failed">;
  restore(
    snapshot: LayoutSnapshot,
  ): Promise<{ latent: TabRecord[]; degradedFlat: boolean }>;
  /** True when every editor closed — the platform close is vetoable. */
  closeAll(): Promise<boolean>;
  /** Async because the real check rides on the (lazily initialized) editor service. */
  hasDirty(): Promise<boolean>;
  saveAll(): Promise<boolean>;
  confirmDirty(): Promise<"save" | "cancel">;
  loadBucket(projectKey: string): LayoutBucket | undefined;
  saveBucket(projectKey: string, bucket: LayoutBucket): void;
  roaming: RoamingDeps | undefined;
  notifyRestoreLoss(latentCount: number, degradedFlat: boolean): void;
  /** The dumb store setter (`setActiveProjectKey`) — called only after capture succeeded. */
  applyActiveKey(projectKey: string): void;
}

const FIRST_FETCH_WAIT_MS = 2_000;

export function createLayoutSwitcher(
  deps: SwitchDeps,
  initialKey: string,
): {
  switchTo(nextKey: string): Promise<void>;
} {
  let running: Promise<void> = Promise.resolve();
  let active = false;
  let queuedKey: string | undefined;
  /**
   * The one ledger of which project's layout is live. A caller-supplied
   * "current key" cannot be trusted: every abort path before applyActiveKey
   * (dirty-cancel, failed save, capture/storage failure) leaves the previous
   * project live while the caller's sampled key has moved on — a queued job
   * would then capture the old layout into the wrong bucket and push it to
   * roaming under the wrong key. The ledger moves in exactly one place,
   * lock-step with the store's key.
   */
  let liveKey = initialKey;

  async function run(nextKey: string): Promise<void> {
    // Checked at run start, not enqueue: a queued job whose target equals the
    // now-live key (e.g. after the switch ahead of it aborted) is a no-op.
    if (nextKey === liveKey) return;

    // 1. Dirty gate — before any mutation, so cancel is a true no-op (spec §6.1).
    if (await deps.hasDirty()) {
      const choice = await deps.confirmDirty();
      if (choice === "cancel") return;
      // A failed save is a cancel too: proceeding would run closeAll into a
      // native confirm dialog on the still-dirty editor, mid-switch.
      if (!(await deps.saveAll())) return;
    }

    // 2. Capture the outgoing project — filed under the ledger's key, which is
    //    what the live layout actually belongs to.
    const captured = await deps.capture();
    if (captured === "failed") {
      // Distinct from "empty" on purpose: a failed capture means an
      // arrangement exists but was NOT saved, so it must not be torn down —
      // proceeding would close every editor with no bucket to bring them back.
      console.warn("[cadre] project switch: capture failed, aborting switch");
      return;
    }
    if (captured !== "empty") {
      const existing = deps.loadBucket(liveKey);
      const bucket: LayoutBucket = {
        snapshot: mergeLatent(captured, existing?.snapshot.latent ?? []),
        baseUpdatedAt: existing?.baseUpdatedAt ?? null,
        ...(existing?.noUpload ? { noUpload: true } : {}),
      };
      deps.saveBucket(liveKey, bucket);
      if (!bucket.noUpload) deps.roaming?.push(liveKey, bucket);
    }

    // 3. Only now do the store key and the ledger move, together — a crash
    //    before this (including a saveBucket storage failure above) leaves
    //    the old project active with its bucket intact (spec §6).
    deps.applyActiveKey(nextKey);
    liveKey = nextKey;

    if (!(await deps.closeAll())) {
      // The key HAS moved: Explorer shows the target while the editor keeps
      // the old project's surviving tabs. That is the acceptable half of the
      // trade-off — restoring on top of tabs that refused to close is worse,
      // and the next switch captures/heals whatever the user leaves behind.
      console.warn("[cadre] project switch: close was vetoed, aborting restore");
      return;
    }

    // 4. Resolve the incoming project by lineage.
    if (deps.roaming) await deps.roaming.awaitFirstFetch(nextKey, FIRST_FETCH_WAIT_MS);
    const resolved = resolveLayout(deps.loadBucket(nextKey), deps.roaming?.resolveRemote(nextKey));

    if (resolved.source === "foreign") {
      // Record the refusal so the eventual capture cannot upload over the
      // foreign blob (spec §7). Any local snapshot is kept but not restored —
      // the workspace stays clean; a bucket with no history carries an empty
      // placeholder snapshot that the next capture replaces.
      deps.saveBucket(nextKey, {
        snapshot: deps.loadBucket(nextKey)?.snapshot ?? emptySnapshot(),
        baseUpdatedAt: resolved.baseUpdatedAt,
        noUpload: true,
      });
      return;
    }

    if (resolved.snapshot === undefined) return; // clean workspace — first time anywhere

    // Write the winner through before restoring, so a crash mid-restore
    // leaves a coherent bucket (spec §7, "failure mid-restore").
    deps.saveBucket(nextKey, { snapshot: resolved.snapshot, baseUpdatedAt: resolved.baseUpdatedAt });

    // 5. Restore. `addLatent`, not `mergeLatent`: the failed tabs are still in
    //    the snapshot's groups, and the capture-side dedupe would read that as
    //    "on screen" and erase them at the next capture (see `addLatent`).
    const report = await deps.restore(resolved.snapshot);
    if (report.latent.length > 0 || report.degradedFlat) {
      const withLatent = addLatent(resolved.snapshot, report.latent);
      deps.saveBucket(nextKey, { snapshot: withLatent, baseUpdatedAt: resolved.baseUpdatedAt });
      deps.notifyRestoreLoss(report.latent.length, report.degradedFlat);
    }
  }

  return {
    switchTo(nextKey) {
      // One switch at a time. A switch requested while another runs waits in a
      // one-slot queue; a newer request replaces the waiting one (supersede,
      // spec §6). The slot stores only the target — where the queued run will
      // be switching *from* is the ledger's business at run time, never the
      // caller's guess at enqueue time.
      if (active) {
        queuedKey = nextKey;
        return running;
      }
      active = true;
      queuedKey = nextKey;
      running = (async () => {
        try {
          // The loop starts synchronously (before switchTo returns), so the
          // job that begins from idle is consumed immediately and can no
          // longer be superseded — only jobs queued behind it can.
          while (queuedKey !== undefined) {
            const next = queuedKey;
            queuedKey = undefined;
            try {
              await run(next);
            } catch (err) {
              // Contain the failure: the shared promise must keep resolving or
              // every later switchTo would return this rejection forever.
              console.warn("[cadre] project switch failed", err);
            }
          }
        } finally {
          active = false;
        }
      })();
      return running;
    },
  };
}
