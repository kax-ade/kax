import type { SessionSummary } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { t as translate } from "../i18n/index.js";
import { selectViewerUserId } from "../store/context.js";

/**
 * Why `session.setDone` will not act, in the order the daemon refuses it.
 *
 * Shared by the two surfaces that offer the gesture - the header's Done button and the chat row's
 * `⋯` menu - because it is a *prediction of the daemon's answer*, and two copies of a prediction are
 * two chances to predict differently. The same shape as `SessionPanel`'s `composerReason`: the
 * daemon's refusals are already written down (`refuse_observer`, then the liveness check), so this
 * is a pane stating them *before* the click rather than a second authorization check. `undefined`
 * when there is nothing to explain.
 *
 * **Keyed on `state`, not on `status`** (spec D4). `status` says the *conversation* is ongoing and
 * stays `running` for a long time whether or not anything is executing it, so gating on it blocked
 * Done on very nearly every session. `state` is the "what is running this now" axis, and its `dead`
 * value is documented as the ordinary resting state of a healthy conversation somebody will resume
 * tomorrow - which is exactly the session a person wants to file.
 *
 * **Liveness only blocks the marking direction.** Clearing `done` on a live session is allowed by
 * design - it is the recovery path when a filed conversation gets awakened - so a reader looking at
 * a done session that started moving again is offered the way out rather than told to wait.
 *
 * A key resolved per call, not a `const`: a module-scope string would freeze whatever language was
 * loaded when this file was first imported.
 */
export function setDoneReason(
  state: SessionSummary["state"] | undefined,
  isObserver: boolean,
  done: boolean,
): string | undefined {
  if (isObserver) return translate("session.sessionHeader.doneObserver");
  // Absent reads as `dead`, matching the schema's own default: a daemon that predates the field is
  // not asserting that something is running.
  if (!done && state !== undefined && state !== "dead") return translate("session.sessionHeader.doneRunning");
  return undefined;
}

/**
 * The reader's role on one session, derived from presence plus the id the daemon knows this client
 * by, and defaulting to `collaborator`.
 *
 * The default is the honest one for a control that only *predicts* a refusal: a session with no
 * presence yet (nothing attached, a local daemon that sends none) would otherwise have every write
 * on it greyed out with a sentence about a role nobody assigned.
 */
export function useIsSessionObserver(sessionId: string): boolean {
  const viewers = useSessionState((s) => s.presence.get(sessionId));
  const userId = useSessionState(selectViewerUserId);
  return (viewers?.find((v) => v.userId === userId)?.role ?? "collaborator") === "observer";
}
