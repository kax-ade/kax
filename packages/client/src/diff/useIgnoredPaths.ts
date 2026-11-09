import { useEffect, useMemo, useState } from "react";
import { useOptionalController } from "../react/context.js";
import type { Checkout } from "./editScope.js";

/**
 * Which files a checkout's VCS ignores, for the edited-files card's "Other files" group (owner,
 * 2026-10-21). Asked of the VCS plugin through `vcs.status` with `ignored: true`, once per checkout
 * and remembered briefly: a card re-renders on every token of a live turn, and the ignore rules of a
 * checkout do not change between them.
 *
 * An ignored **directory** comes back as one entry ending in `/` (`git status --ignored` reports
 * `target/` rather than its ten thousand files), so a path is ignored when it is listed or lies under
 * a listed directory.
 */

const TTL_MS = 30_000;

interface Entry {
  at: number;
  /** Relative paths, `/`-separated; a directory ends in `/`. */
  ignored: readonly string[];
}

const cache = new Map<string, Entry>();
const inFlight = new Map<string, Promise<void>>();

const keyOf = (machineId: string, root: string) => `${machineId}\u0000${root}`;

/** Test hook. */
export function resetIgnoredPaths(): void {
  cache.clear();
  inFlight.clear();
}

/** Whether `relative` is listed in `ignored`, or under a listed directory. */
export function isIgnoredIn(ignored: readonly string[], relative: string): boolean {
  const path = relative.replace(/\\/g, "/");
  return ignored.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry));
}

/**
 * `isIgnored(checkout, relative)` for the given checkouts on `machineId`, filled in as each answer
 * lands. Until then nothing counts as ignored, so the card first draws every workspace file and then
 * folds the ignored ones -- never the other way round.
 */
export function useIgnoredPaths(
  machineId: string | undefined,
  checkouts: readonly Checkout[],
): (checkout: Checkout, relative: string) => boolean {
  const controller = useOptionalController();
  const [version, setVersion] = useState(0);
  const roots = checkouts.map((checkout) => checkout.root).join("\u0000");
  /*
    Which TTL window this render falls in. A dependency of the effect below, so a card that stays
    mounted re-asks once its answer is older than the TTL, on its next render -- and a card renders
    on every token of a live turn (Codex review, P2: it used to ask once and keep that for good).
  */
  const window = Math.floor(Date.now() / TTL_MS);

  useEffect(() => {
    // A controller without the method (an older test double, a minimal embedding) ignores nothing.
    if (typeof controller?.readVcsStatus !== "function" || machineId === undefined || roots === "") return;
    let live = true;
    for (const root of roots.split("\u0000")) {
      const key = keyOf(machineId, root);
      const held = cache.get(key);
      if (held && Date.now() - held.at < TTL_MS) continue;
      let pending = inFlight.get(key);
      if (!pending) {
        pending = Promise.resolve()
          .then(() => controller.readVcsStatus(machineId, root, true))
          .then((result) => {
            const ignored = result.files.filter((file) => file.status === "ignored").map((file) => file.path.replace(/\\/g, "/"));
            cache.set(key, { at: Date.now(), ignored });
          })
          // A root no VCS can answer for has nothing ignored; remember that too, briefly.
          .catch(() => { cache.set(key, { at: Date.now(), ignored: [] }); })
          .finally(() => { inFlight.delete(key); });
        inFlight.set(key, pending);
      }
      void pending.then(() => { if (live) setVersion((v) => v + 1); });
    }
    return () => { live = false; };
  }, [controller, machineId, roots, window]);

  return useMemo(() => {
    void version;
    return (checkout: Checkout, relative: string) => {
      if (machineId === undefined) return false;
      const held = cache.get(keyOf(machineId, checkout.root));
      return held !== undefined && isIgnoredIn(held.ignored, relative);
    };
  }, [machineId, version]);
}
