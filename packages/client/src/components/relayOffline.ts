/**
 * **The one thing a relay-only control asks before offering itself.**
 *
 * A hook plus a message key rather than a condition each surface re-derives, because there are a
 * dozen such surfaces — sharing, invites, members, archives, fork-resume, rename, enrolment,
 * recovery — and the way a set that size drifts is each holding its own version of the test. A
 * control added later has one thing to read.
 *
 * # Disabled, not hidden
 *
 * The opposite of what the local-mode spec's D5 chose, and for the reason that made D5 right there.
 * D5 was about a context with **no account**, where a relay control has nothing to act on and never
 * will on that screen; here they will work again the moment the relay answers, so hiding them would
 * re-lay the screen on every blip and leave a reader who had just been using one wondering where it
 * went.
 *
 * # Why the tooltip is about the network
 *
 * "Unavailable while the relay network is disconnected", not "you cannot do this". Nothing about
 * this reader's permissions has changed, and a refusal phrased as one sends them looking for access
 * they already hold — the same trap `forgetMachine` records for a stale key refusal.
 */
import { useSessionState } from "../react/context.js";
import { selectRelayOffline } from "../store/context.js";
import type { MessageKey } from "../i18n/index.js";

/** The sentence every control disabled by an outage shares. See the note above. */
export const RELAY_OFFLINE_TOOLTIP = "connection.relayOffline.controlTooltip" satisfies MessageKey;

/** Whether the relay behind the active context is unreachable. Always false in a local context. */
export function useRelayOffline(): boolean {
  return useSessionState(selectRelayOffline);
}
