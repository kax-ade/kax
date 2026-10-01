import { useEffect, useId, useRef, useState } from "react";
import { Ban, Check, X } from "lucide-react";
import { isTypingTarget } from "../hooks/useKeybindings.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { attributedName } from "./attribution.js";
import type { PermissionResolution } from "./permissionBar.js";

/**
 * How long **Allow** stays inert after a request appears.
 *
 * Long enough that a click already in flight cannot land on a question that arrived in the meantime,
 * short enough that a reader who has actually read the request never notices it. This is the same
 * reasoning browsers use to delay activation on permission dialogs.
 */
const ALLOW_ARM_MS = 400;

/**
 * The element a prompt may take focus *within*.
 *
 * `SessionPanel` marks its root with it. Without a scope the prompt would take focus from wherever it
 * happened to be, including another pane's composer.
 */
export const PROMPT_SCOPE_ATTR = "data-session-panel";

/**
 * The highest-stakes control in the app: a running agent is asking to do something.
 *
 * Three accessibility properties are load-bearing, and it had none of them.
 *
 * 1. **It announces itself.** `role="alertdialog"`, named by its heading and described by the
 *    request, so it is spoken when it appears rather than sitting silently in the page. A plain
 *    `div` was reachable only by a reader who happened to go looking for it.
 * 2. **Focus moves to it.** `SessionPanel` renders this *before* the composer in DOM order, so a
 *    user typing had to Shift+Tab **backwards** past nothing in particular to find a decision they
 *    were never told existed. Focus goes to **Deny**: an approval must be a deliberate act, and the
 *    safe default is the one that costs nothing to correct.
 * 3. **Focus comes back.** Once decided (or when the prompt goes away) focus returns where it came
 *    from - and *only* if focus is still in here, so a user who has already moved on is not yanked
 *    back.
 *
 * `role="alertdialog"` without `aria-modal` is deliberate: this is an inline bar in the transcript
 * column, not an overlay, and claiming modality would tell assistive tech the rest of the pane is
 * inert when it is not.
 */
export function PermissionPrompt({
  requestId,
  tool,
  onDecide,
  resolution,
  withdrawal,
}: {
  requestId: string;
  tool: string;
  onDecide: (requestId: string, decision: "allow" | "deny") => void;
  resolution?: PermissionResolution;
  /**
   * The request can no longer be answered, and why (`permission_withdrawn`).
   *
   * Rendered here rather than by removing the bar, and the difference is the whole point of the
   * event. A prompt that simply vanished would leave a reader wondering whether they missed a
   * decision, or whether the app dropped one; a prompt that stays and says *why* it stopped being a
   * question tells them the tool call was refused on a deadline (or that the agent went away) and
   * that nobody decided it. **Never phrased as a decision**, because it is not one — there is no
   * name to put on it, and inventing one is exactly what the separate event kind exists to avoid.
   */
  withdrawal?: { reason: string };
}) {
  const t = useT();
  const container = useRef<HTMLDivElement>(null);
  const denyButton = useRef<HTMLButtonElement>(null);
  /** Where focus was when this became actionable, so a decision hands it straight back. */
  const cameFrom = useRef<HTMLElement | null>(null);
  const pending = resolution === undefined && withdrawal === undefined;
  /**
   * The request a decision has already been sent for.
   *
   * **Clicking Allow used to change nothing on screen.** The bar waits for the daemon's
   * `approval_resolved`, so a user on a slow link got no acknowledgement and clicking twice was the
   * ordinary response, not a freak one.
   */
  const [sentFor, setSentFor] = useState<string | null>(null);
  const decided = sentFor === requestId;
  /**
   * Whether **Allow** has been on screen long enough for this particular request to have been read.
   *
   * This is the guard for the measured defect, and the defect is worse than a double-send. The bar
   * shows *the latest unanswered request* (`SessionPanel`), so when one resolves and another arrives
   * the same element, in the same place, with the same button at the same coordinates, silently
   * becomes a different question. A second click intended for the first request therefore approves a
   * command the user has never seen — measured going from a test-run command to `rm -rf /`, and
   * back-to-back tool calls are how these agents normally behave.
   *
   * So a newly-arrived request cannot be approved by a click that was already on its way. **Deny is
   * deliberately not delayed**: it is the safe direction, and making the conservative answer harder
   * to give than the dangerous one would be the wrong trade.
   */
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    setSentFor(null);
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), ALLOW_ARM_MS);
    return () => clearTimeout(timer);
  }, [requestId]);
  /**
   * Ids rather than a bare `aria-label`: the name and the description are the text already on screen,
   * and duplicating them into an attribute is how the two drift apart.
   *
   * `useId`, not the request id: a split editor can show the same session in two panes, `requestId`
   * can be empty for a malformed event, and an id containing whitespace is not a valid IDREF - all
   * three produce an `aria-describedby` that resolves to the wrong element or to none.
   */
  const idBase = useId();
  const titleId = `${idBase}-title`;
  const bodyId = `${idBase}-body`;

  useEffect(() => {
    if (!pending) return undefined;
    const previous = document.activeElement;
    /**
     * Take focus, but never *out of somewhere else the user is working*.
     *
     * A pane the reader is not looking at can have a pending request too - a second session in a
     * split, or a background tab's - and yanking focus out of the composer they are typing in, or out
     * of an open menu, would be the same sin as this prompt being unreachable, in the other
     * direction. So focus moves only from `<body>` (nobody is anywhere) or from inside this prompt's
     * own session panel.
     */
    /**
     * **Never out of a field someone is typing in**, wherever it is.
     *
     * The scope rule below was written to stop a background pane's prompt stealing focus, and it
     * allowed taking it from anywhere *inside* this prompt's own panel. The composer is inside that
     * panel. So the one place focus must never be taken from was the one place the rule permitted,
     * and it was measured doing it: a half-typed draft stayed half-typed while the rest of the
     * sentence went to the Deny button - where its first space **activated Deny**, recording a
     * decision the user never made, attributed to them.
     *
     * Deny is the conservative direction, so nothing unsafe was granted. That does not make an
     * unmeant decision in an audit trail acceptable.
     */
    const typing = isTypingTarget(previous);
    const scope = container.current?.closest(`[${PROMPT_SCOPE_ATTR}]`);
    const mayTake =
      !typing &&
      (previous === null ||
        previous === document.body ||
        scope === null ||
        scope === undefined ||
        scope.contains(previous));
    cameFrom.current = previous instanceof HTMLElement ? previous : null;
    if (mayTake) denyButton.current?.focus();
    return () => {
      // Restore only if this prompt still holds focus. `document.activeElement` is `<body>` by the
      // time an unmount's cleanup runs (the nodes are already detached), and it is the Deny button
      // when the prompt merely stops being actionable - both mean the user has not moved elsewhere.
      const active = document.activeElement;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- read at cleanup time on purpose: the question is whether this still holds focus *now*
      const heldFocus = active === null || active === document.body || container.current?.contains(active) === true;
      const target = cameFrom.current;
      cameFrom.current = null;
      if (heldFocus && target?.isConnected === true) target.focus();
    };
  }, [pending, requestId]);

  return (
    <div
      ref={container}
      {...(pending ? { role: "alertdialog", "aria-labelledby": titleId, "aria-describedby": bodyId } : { role: "status" })}
      // Wraps: a long tool identifier used to push Allow and Deny out of a narrow pane.
      className="my-2 flex flex-wrap items-center gap-2 rounded-md px-3 py-2 text-sm"
      style={{
        // The warn ring is gone with every other ring; the wash goes 12% -> 18% to keep the same
        // "this one is different" weight it had when an edge was doing half the work. Still
        // translucent, so it tints whichever surface the prompt is rendered onto rather than
        // covering it, and still nowhere near an opaque fill that would fight the text.
        backgroundColor: "color-mix(in srgb, var(--color-warn) 18%, transparent)",
      }}
    >
      <span className="sr-only" id={titleId}>
        {t("spawn.permissionPrompt.title")}
      </span>
      <span id={bodyId} className="min-w-0 max-w-full [overflow-wrap:anywhere]">{t("spawn.permissionPrompt.body", { tool })}</span>
      <span className={`ml-auto flex min-w-0 max-w-full gap-2 [overflow-wrap:anywhere] ${pending ? "shrink-0" : ""}`}>
        {resolution ? (
          /*
            The decision and the decider are one key rather than "Approved" beside a hand-written
            " by ": the word order of "X by Y" is not universal, and a translator handed "Approved"
            alone cannot see what follows it. The icon stays outside, which is what keeps the space
            in front of the sentence exactly where it was.
          */
          <span className="text-muted-foreground">
            {resolution.decision === "allow"
              ? <><Check className="inline h-3 w-3" aria-hidden /> {t("spawn.permissionPrompt.approvedBy", { name: attributedName(t, resolution) })}</>
              : <><X className="inline h-3 w-3" aria-hidden /> {t("spawn.permissionPrompt.deniedBy", { name: attributedName(t, resolution) })}</>}
          </span>
        ) : withdrawal ? (
          // "Withdrawn", never "Denied by …": the reason travels verbatim from whoever withdrew it,
          // and no name goes on a line nobody signed.
          <span className="text-muted-foreground">
            <Ban className="inline h-3 w-3" aria-hidden /> {t("spawn.permissionPrompt.withdrawn", { reason: withdrawal.reason })}
          </span>
        ) : (
          <>
            {/*
              Disabled once decided, so the click is acknowledged and cannot be repeated, and
              disabled until `armed` so a request that has only just replaced another cannot be
              approved by a click aimed at its predecessor. `aria-disabled` is not enough here - this
              must not be actionable, not merely announced as inert.
            */}
            <Button
              size="sm" variant="default"
              disabled={decided || !armed}
              onClick={() => { setSentFor(requestId); onDecide(requestId, "allow"); }}
            >
              {decided ? t("spawn.permissionPrompt.sending") : t("spawn.permissionPrompt.allow")}
            </Button>
            {/*
              **Deny is never delayed and never gated on `armed`.** It is the conservative answer, and
              a design that makes the safe direction harder to reach than the dangerous one has the
              trade backwards. It is still disabled once decided, because sending twice is noise.
            */}
            <Button
              ref={denyButton}
              size="sm" variant="ghost"
              disabled={decided}
              onClick={() => { setSentFor(requestId); onDecide(requestId, "deny"); }}
            >
              {decided ? t("spawn.permissionPrompt.sending") : t("spawn.permissionPrompt.deny")}
            </Button>
          </>
        )}
      </span>
    </div>
  );
}
