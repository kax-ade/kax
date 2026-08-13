/**
 * The serialized project-switch flow (spec §6): capture -> close -> restore,
 * one at a time, with capture suppressed while a restore is in flight. All
 * effects are injected; this file owns only ordering, lineage and the gate
 * hand-offs, which is what makes Codex F1's race untestable claims testable.
 */
import {
  LAYOUT_SNAPSHOT_VERSION,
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
  capture(): Promise<LayoutSnapshot | undefined>;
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

function emptySnapshot(): LayoutSnapshot {
  return {
    v: LAYOUT_SNAPSHOT_VERSION,
    savedAt: new Date().toISOString(),
    viewport: { w: 0, h: 0 },
    geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
    maximizedGroup: null,
    groups: [{ tabs: [], active: 0 }],
    activeGroup: 0,
    latent: [],
  };
}

export function createLayoutSwitcher(deps: SwitchDeps): {
  switchTo(nextKey: string, currentKey: string): Promise<void>;
} {
  let running: Promise<void> = Promise.resolve();
  let active = false;
  let queued: { nextKey: string; currentKey: string } | undefined;

  async function run(nextKey: string, currentKey: string): Promise<void> {
    if (nextKey === currentKey) return;

    // 1. Dirty gate — before any mutation, so cancel is a true no-op (spec §6.1).
    if (await deps.hasDirty()) {
      const choice = await deps.confirmDirty();
      if (choice === "cancel") return;
      // A failed save is a cancel too: proceeding would run closeAll into a
      // native confirm dialog on the still-dirty editor, mid-switch.
      if (!(await deps.saveAll())) return;
    }

    // 2. Capture the outgoing project.
    const captured = await deps.capture();
    if (captured) {
      const existing = deps.loadBucket(currentKey);
      const bucket: LayoutBucket = {
        snapshot: mergeLatent(captured, existing?.snapshot.latent ?? []),
        baseUpdatedAt: existing?.baseUpdatedAt ?? null,
        ...(existing?.noUpload ? { noUpload: true } : {}),
      };
      deps.saveBucket(currentKey, bucket);
      if (!bucket.noUpload) deps.roaming?.push(currentKey, bucket);
    }

    // 3. Only now does the key move — a crash before this (including a
    //    saveBucket storage failure above) leaves the old project active
    //    with its bucket intact (spec §6).
    deps.applyActiveKey(nextKey);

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

    // 5. Restore.
    const report = await deps.restore(resolved.snapshot);
    if (report.latent.length > 0 || report.degradedFlat) {
      const withLatent = mergeLatent(
        { ...resolved.snapshot, latent: [] },
        [...resolved.snapshot.latent, ...report.latent],
      );
      deps.saveBucket(nextKey, { snapshot: withLatent, baseUpdatedAt: resolved.baseUpdatedAt });
      deps.notifyRestoreLoss(report.latent.length, report.degradedFlat);
    }
  }

  return {
    switchTo(nextKey, currentKey) {
      // One switch at a time. A switch requested while another runs waits in a
      // one-slot queue; a newer request replaces the waiting one (supersede,
      // spec §6). The slot keeps the *first* queued currentKey — that is the
      // key the in-flight switch is making active, i.e. what the queued run
      // will actually be leaving.
      if (active) {
        queued = { nextKey, currentKey: queued?.currentKey ?? currentKey };
        return running;
      }
      active = true;
      queued = { nextKey, currentKey };
      running = (async () => {
        try {
          // The loop starts synchronously (before switchTo returns), so the
          // job that begins from idle is consumed immediately and can no
          // longer be superseded — only jobs queued behind it can.
          while (queued) {
            const job = queued;
            queued = undefined;
            try {
              await run(job.nextKey, job.currentKey);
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
