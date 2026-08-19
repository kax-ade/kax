import { useEffect, useState } from "react";
import { useSessionState } from "../react/context.js";
import { selectActiveServer, selectLocalMachineId } from "../store/context.js";
import { readMachineOwner } from "../relay/machine-owner.js";

/**
 * "own" is the only answer that unlocks a write: it is what lets the spawn dialog offer a path that
 * does not exist yet. Everything else - refused, unreachable, not asked - is "other", because a
 * machine somebody else owns must not be handed a directory-registering call that its daemon would
 * refuse anyway, and an unknown answer is not evidence of permission.
 */
export type MachineOwnership = "own" | "other" | "pending";

/**
 * One probe per machine per **identity** per session, and it never needs invalidating: a machine's
 * owner is set when it enrols and there is no relay route that moves it. A *failed* probe is deleted
 * instead of cached, so a relay that was briefly down does not lock the answer to "other" for the
 * whole session.
 *
 * Keyed on the user as well as the relay, not on `relayUrl|machineId`: two accounts can be signed in
 * to one relay, and a key that named only the relay would hand the second account the first one's
 * answer - offering "New path..." on a machine it does not own, or refusing one it does.
 */
const answers = new Map<string, Promise<boolean>>();

/** What a cached answer is an answer *to*. Two accounts on one relay are two different questions. */
function cacheKey(relayUrl: string, userId: string, machineId: string): string {
  return `${relayUrl}|${userId}|${machineId}`;
}

/** Test seam: forget every probe, so a case can count the requests its own render makes. */
export function resetMachineOwnershipCache(): void {
  answers.clear();
}

/**
 * Whether the signed-in user owns a machine.
 *
 * Two sources, cheapest first:
 *
 * 1. `selectLocalMachineId` - the machine this GUI is connected to directly is this user's by
 *    construction, needs no request, and is the only answer available when the relay is unreachable.
 * 2. `GET /machines/{id}/owner`, which is owner-only and conceals every refusal as a 401. That is
 *    what makes a second machine you own - one you are not sitting at - answer "own" too.
 *
 * `enabled` is the caller's way of saying the answer is load-bearing right now. It is false in a
 * local context and for a project that is not a relay one, so the ordinary case fires no requests at
 * all, and a relay probe happens when a dialog is actually opened rather than once per sidebar row.
 */
export function useMachineOwnership(
  machineId: string,
  enabled: boolean,
  fetchImpl: typeof fetch = fetch,
): MachineOwnership {
  const server = useSessionState(selectActiveServer);
  const localMachineId = useSessionState(selectLocalMachineId);
  const isLocal = localMachineId !== undefined && localMachineId === machineId;
  /**
   * The answer **and the question it answers**, because the question can move under a mounted
   * component: the active server changes when a context is switched. Holding the bare boolean let a
   * `true` from the previous identity keep reading as "own" until the new probe resolved, which is a
   * window where a write path is unlocked on no evidence. A key that no longer matches is `pending`.
   */
  const [owned, setOwned] = useState<{ key: string; value: boolean } | undefined>();
  const key = server ? cacheKey(server.relayUrl, server.userId, machineId) : undefined;

  useEffect(() => {
    if (isLocal || !enabled || !server || key === undefined) return;
    let probe = answers.get(key);
    if (!probe) {
      const identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey };
      probe = readMachineOwner(server.relayUrl, identity, machineId, fetchImpl)
        .then((owner) => owner !== undefined)
        .catch(() => {
          // Not an answer, so it must not be remembered as one - see `answers`.
          answers.delete(key);
          return false;
        });
      answers.set(key, probe);
    }
    let live = true;
    void probe.then((value) => {
      if (live) setOwned({ key, value });
    });
    return () => {
      live = false;
    };
  }, [isLocal, enabled, server, key, machineId, fetchImpl]);

  if (isLocal) return "own";
  if (!enabled || !server) return "other";
  if (owned === undefined || owned.key !== key) return "pending";
  return owned.value ? "own" : "other";
}
