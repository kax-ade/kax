import { isExecutableFile } from "./executable.js";

/**
 * Whether the program an adapter drives can be launched on **this** machine, and why not when it
 * cannot.
 *
 * The distinction this type exists to make is *supported* vs *available*. A registered adapter says
 * CADRE knows how to drive a vendor; it says nothing about whether that vendor's CLI is installed
 * here. `cadre daemon status` used to print the first and call it the second — `vendors claude,
 * codex` on a machine with neither — which is the worst possible answer for the one line a user
 * reads while working out why a spawn failed.
 *
 * The reason is the resolver's own failure message, verbatim, because those messages already name the
 * problem *and* the fix (install it, or set `CADRE_CLAUDE_PATH`/`CADRE_CODEX_PATH`) and are the same
 * sentence the spawn would have failed with. A second, shorter edition of them here would be a
 * second thing to keep true.
 */
export type AdapterAvailability =
  | { available: true }
  | { available: false; reason: string };

export interface AvailabilityProbeDeps {
  /** Full resolution: the executable path, or a throw whose message is the reason. */
  resolve: () => string;
  /**
   * Cheap re-check of a path this probe resolved before. Defaults to {@link isExecutableFile} — one
   * `stat` against the answer, instead of the whole `PATH` walk again.
   */
  stillThere?: (path: string) => boolean;
}

/**
 * A probe with the previous answer tried first — the shape `packages/client/src-tauri/src/node.rs`
 * settled on for the same problem, for the same reasons.
 *
 * **Why a memo at all.** Resolution is a `PATH` walk with a `stat` per candidate, and on Windows it
 * is a `stat` per candidate *per `PATHEXT` entry*. Measured on a 65-entry `PATH`: 2.3 ms when the
 * program is found, 6.8 ms (≈780 `stat`s) when it is not. This runs on every `daemon.info` — which
 * the desktop app polls — and on every relay `uplink.hello`, for each registered adapter, on the
 * daemon's event loop.
 *
 * **Why it is not a cache.** Remembering "found" is safe because the answer is re-checked: one
 * `stat` on the path we last resolved, and the moment it stops answering the memo is dropped and the
 * full search runs again (an uninstall, a version manager switching, an upgrade that moved it).
 * Remembering "not found" would be a different and much worse thing — a claim that the machine has
 * not changed. **A vendor CLI installed after the daemon started must become available without a
 * restart**, so a negative answer is never remembered and costs the full walk every time. That is
 * the same trade node.rs took (it re-walks on every failed poll) and it is affordable for the same
 * reason: ~7 ms per vendor against a status call every 10 s at worst.
 *
 * One accepted limitation: with `CADRE_CLAUDE_PATH`/`CADRE_CODEX_PATH` set to a valid executable,
 * the memo holds that path, so a *change* to the variable inside one daemon's lifetime is not seen
 * until the file it named stops existing. Overrides are read from the daemon's own environment and a
 * daemon does not get a new one without restarting.
 */
export function createAvailabilityProbe(deps: AvailabilityProbeDeps): () => AdapterAvailability {
  const stillThere = deps.stillThere ?? isExecutableFile;
  let resolved: string | undefined;
  return () => {
    if (resolved !== undefined) {
      if (stillThere(resolved)) return { available: true };
      resolved = undefined;
    }
    try {
      resolved = deps.resolve();
      return { available: true };
    } catch (err) {
      return { available: false, reason: err instanceof Error ? err.message : String(err) };
    }
  };
}
