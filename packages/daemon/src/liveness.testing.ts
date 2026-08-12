import type { SessionOccupant, Vendor } from "@cadre/protocol";
import type { LivenessProbe } from "./liveness.js";

/**
 * A liveness probe that answers the same thing about everything.
 *
 * Tests that want a conversation to read `occupied` have to *say so*, because the daemon's default
 * is now `dead` — no signal means nothing was seen running it. Before this existed, a test could get
 * `occupied` by accident (by omitting a probe), which is precisely the accident that made the old
 * model's read-only-forever behaviour look intentional.
 */
export function probeReporting(
  occupant: SessionOccupant | null,
  opts: { stopRefusal?: string | null } = {},
): LivenessProbe & { stopped: SessionOccupant[] } {
  const stopped: SessionOccupant[] = [];
  return {
    stopped,
    occupantOf: () => occupant,
    refresh: async () => false,
    stop: async (_vendor: Vendor, target: SessionOccupant) => {
      stopped.push(target);
      return opts.stopRefusal ?? null;
    },
  };
}

/**
 * A probe whose answer can be changed between refreshes, for the alive→dead and occupied→dead
 * transitions — the ones the old model could not express at all.
 */
export function mutableProbe(initial: SessionOccupant | null): LivenessProbe & {
  set(next: SessionOccupant | null): void;
  refreshes: number;
} {
  let current = initial;
  const probe = {
    refreshes: 0,
    set(next: SessionOccupant | null) { current = next; },
    occupantOf: () => current,
    refresh: async () => { probe.refreshes += 1; return true; },
    stop: async () => null,
  };
  return probe;
}
