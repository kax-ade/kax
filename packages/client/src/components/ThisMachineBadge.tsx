import { useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { useLocalDaemonControls } from "../daemon/context.js";
import { sameRelay } from "../daemon/enrolment.js";
import { selectActiveRelayUrl } from "../store/context.js";

/**
 * **Which roster row is the box the reader is sitting at.**
 *
 * Worth a hook rather than a comparison at each call site, because the answer is spelled differently
 * in the two contexts and neither spelling is guessable from the row:
 *
 * - **Local context.** `undefined`, deliberately. There is exactly one machine, the synthesized
 *   `LOCAL_MACHINE`, and it is already *called* "This machine" -- so a badge saying the same
 *   thing beside it is noise with nothing to distinguish it from. Caught by the local-boot e2e, where
 *   the badge and the name became two elements reading the same words.
 * - **Relay context.** This box is enrolled under a *relay-minted* machine id, which only the daemon
 *   knows -- it holds one `(relayUrl, machineId)` binding per relay it is enrolled with
 *   (`daemon/enrolment.ts`). So the id is read from the binding for the **active** relay, and a box
 *   enrolled with two relays is correctly a different machine on each.
 *
 * `undefined` when the daemon has not answered, or is too old to report bindings, or this box is not
 * enrolled with the active relay. That is the honest answer and it renders nothing: a badge that
 * guessed would mark somebody else's machine as the reader's own, which is worse than no badge.
 */
export function useThisMachineId(): string | undefined {
  const daemon = useLocalDaemonControls();
  const relayUrl = useSessionState(selectActiveRelayUrl);
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const bindings = daemon.status?.info?.bindings;

  // See the note above: one machine, already named for what this badge would say.
  if (contextKind === "local") return undefined;
  if (relayUrl === undefined) return undefined;
  return bindings?.find((binding) => sameRelay(binding.relayUrl, relayUrl))?.machineId;
}

/**
 * The chrome every badge on a machine row shares: shape, size, and the fact that it is *small*.
 *
 * Exported because the row grew a second badge (`NoAccessBadge`), and two badges on one line that
 * disagree about their own height is precisely how "badges must be small, in all places" stops being
 * true. Only the fill and the ink are left to the caller, because those are what the badges differ
 * in; everything a reader would notice as a size is here.
 */
export const ROW_BADGE_CLASS = "shrink-0 rounded px-1 text-[9px] uppercase leading-[1.35] tracking-wide";

/**
 * A small mark saying "this one is the machine you are on".
 *
 * Deliberately **text, not a dot.** The liveness dot beside it already carries a colour and a
 * meaning, and a second dot would be two swatches to learn; this row also appears in lists where a
 * reader is choosing *where to run something*, which is the moment the distinction matters most.
 *
 * Sized to sit inside a row without changing its height -- `text-[9px]`, no vertical padding, the
 * same `bg-accent` wash the surrounding fills use. The instruction was explicit that it be small
 * everywhere, so the size lives in {@link ROW_BADGE_CLASS} rather than being passed in and drifting
 * per call site.
 */
export function ThisMachineBadge({ className }: { className?: string } = {}) {
  const t = useT();
  return (
    <span
      className={`${ROW_BADGE_CLASS} bg-accent text-muted-foreground${className === undefined ? "" : ` ${className}`}`}
    >
      {t("session.chatList.thisMachineBadge")}
    </span>
  );
}
