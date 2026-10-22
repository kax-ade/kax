import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { FolderVerdictMsg } from "@cadre/protocol";
import { useController } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { DiscoveredFolder } from "./session-list.js";
import { normalizePath } from "./machine-overview.js";

/**
 * Which detected folders are worth offering as a project (#1382), as the machine judged them.
 *
 * The import page lists every folder a local session ran in, and on a real machine that list holds
 * the home directory, `System32`, the temp directory, CADRE's own install folder, Codex's dated
 * scratch folders and folders deleted since. Only the machine can tell those apart, so the page asks
 * it (`project.vetFolders`) and keeps the answers here, per controller, so the page and auto register
 * ask once between them.
 *
 * A folder's entry is:
 *
 * - **absent** while it has not been asked about, or the question is in flight;
 * - **`null`** when no verdict is coming: the daemon predates the command, timed out, or refused. That
 *   reads as "an ordinary folder", which is exactly the list as it was before vetting existed;
 * - the verdict otherwise.
 *
 * **Keyed by folder, not by spelling** ({@link folderKey}), for the reason the ticks are.
 */
export type Verdict = FolderVerdictMsg | null | undefined;

/**
 * The key a detected folder is known by: its machine and its path, normalized the way discovery groups
 * folders, because `DiscoveredFolder.path` is whichever session of the group came first --
 * `C:\\Work\\Notes` one launch, `c:/work/notes` the next. A raw key would read those as two folders.
 */
export function folderKey(folder: Pick<DiscoveredFolder, "machineId" | "path">): string {
  return JSON.stringify([folder.machineId, normalizePath(folder.path) || folder.path]);
}

/** How long a verdict is trusted: a folder can be deleted, or made, while the app stays open. */
const FRESH_MS = 5 * 60_000;
/** How often a mounted list looks for expired verdicts. */
const RECHECK_MS = 30_000;
/** The command's own ceiling. */
const BATCH = 500;

interface Entry { verdict: FolderVerdictMsg | null; at: number }

interface Cache {
  entries: Map<string, Entry>;
  inflight: Set<string>;
  listeners: Set<() => void>;
  /** Bumped on every change, so a snapshot read sees a new value. */
  version: number;
}

const caches = new WeakMap<object, Cache>();

function cacheFor(controller: object): Cache {
  let cache = caches.get(controller);
  if (cache === undefined) {
    cache = { entries: new Map(), inflight: new Set(), listeners: new Set(), version: 0 };
    caches.set(controller, cache);
  }
  return cache;
}

function changed(cache: Cache): void {
  cache.version += 1;
  for (const listener of cache.listeners) listener();
}

/** A folder `project.add` would refuse: not offered at all. */
export function isRefused(verdict: Verdict): boolean {
  return verdict?.refusal !== undefined;
}

/** A folder offered but not ticked, and skipped by auto register. */
export function isCautioned(verdict: Verdict): boolean {
  return verdict?.caution !== undefined;
}

/**
 * Ask about every folder not already answered (or answered too long ago), one batch per machine.
 * Exported for tests; components use {@link useFolderVerdicts}.
 */
export function requestVerdicts(
  controller: Pick<Controller, "vetFolders"> | object,
  folders: readonly Pick<DiscoveredFolder, "machineId" | "path">[],
  now: number = Date.now(),
): void {
  const cache = cacheFor(controller);
  const due = new Map<string, { key: string; path: string }[]>();
  for (const folder of folders) {
    const key = folderKey(folder);
    const entry = cache.entries.get(key);
    if (cache.inflight.has(key) || (entry !== undefined && now - entry.at < FRESH_MS)) continue;
    const list = due.get(folder.machineId) ?? [];
    if (!list.some((item) => item.key === key)) list.push({ key, path: folder.path });
    due.set(folder.machineId, list);
  }
  if (due.size === 0) return;
  const vet = (controller as Partial<Pick<Controller, "vetFolders">>).vetFolders;
  for (const [machineId, list] of due) {
    for (let start = 0; start < list.length; start += BATCH) {
      const batch = list.slice(start, start + BATCH);
      if (typeof vet !== "function") {
        // A controller with nothing to ask: no verdict is coming, so say so at once.
        for (const { key } of batch) cache.entries.set(key, { verdict: null, at: now });
        continue;
      }
      for (const { key } of batch) cache.inflight.add(key);
      void vet.call(controller, machineId, batch.map((item) => item.path)).then(
        (verdicts) => {
          batch.forEach(({ key, path }, index) => {
            // Matched by position, and checked by path: a verdict about some other folder is none.
            const verdict = verdicts[index];
            cache.entries.set(key, { verdict: verdict?.path === path ? verdict : null, at: Date.now() });
          });
        },
        (error: unknown) => {
          // Not sent (no connection right now) is not an answer: leave the folders unjudged, so they
          // are asked again on the next request rather than read as ordinary for five minutes. A
          // deadline or a refusal *is* the answer an older daemon gives, and reads as "no verdict".
          if (error instanceof Error && error.message.includes("was not sent")) return;
          for (const { key } of batch) cache.entries.set(key, { verdict: null, at: Date.now() });
        },
      ).finally(() => {
        for (const { key } of batch) cache.inflight.delete(key);
        changed(cache);
      });
    }
  }
  changed(cache);
}

/**
 * The verdict for each of `folders`, asking the machine about any it has not answered. Re-renders as
 * answers arrive. Pass `[]` to ask nothing (auto register, while it is not allowed to act).
 */
export function useFolderVerdicts(
  folders: readonly DiscoveredFolder[],
  { freshOnly = false }: { freshOnly?: boolean } = {},
): (folder: Pick<DiscoveredFolder, "machineId" | "path">) => Verdict {
  const controller = useController();
  const cache = cacheFor(controller);
  const subscribe = useCallback((listener: () => void) => {
    cache.listeners.add(listener);
    return () => { cache.listeners.delete(listener); };
  }, [cache]);
  const version = useSyncExternalStore(subscribe, () => cache.version);
  useEffect(() => {
    requestVerdicts(controller, folders);
    if (folders.length === 0) return;
    // A verdict goes stale (a folder deleted, or made, while the app is open), and nothing else
    // re-asks while discovery's list stays the same. Checked far more often than it expires, so a
    // stale verdict stops being shown within `RECHECK_MS` of expiring rather than up to a whole
    // `FRESH_MS` later: `requestVerdicts` asks only about expired folders, and announces that it did.
    const timer = setInterval(() => requestVerdicts(controller, folders), RECHECK_MS);
    return () => clearInterval(timer);
  }, [controller, folders]);
  return useMemo(
    // `freshOnly`: a stale verdict is no verdict, so auto register never acts on what a folder *was*
    // while the question about what it is now is still out. A page keeps showing the last answer
    // while it is re-asked, rather than dropping every verdict -- and the home directory back into
    // the list -- for the length of a round trip every five minutes.
    () => (folder) => {
      const entry = cache.entries.get(folderKey(folder));
      if (entry === undefined) return undefined;
      return freshOnly && Date.now() - entry.at >= FRESH_MS ? undefined : entry.verdict;
    },
    // `version` is the cache's change counter: a new one is a new answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` stands for `cache.entries`, which mutates in place
    [cache, version, freshOnly],
  );
}
