import { useEffect, useId, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { t as translate, useT } from "../i18n/index.js";
import { selectViewerUserId } from "../store/context.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";

/**
 * The header's worktree actions. They used to be outlined, and this row is otherwise nothing but
 * 10px muted metadata - the ref, the vendor - so dropping the outline and leaving them bare would
 * have made three controls look like two more labels. They take a resting fill instead, the same
 * one `ui/button.tsx`'s outline variant now takes, and the foreground colour that separates a thing
 * you can press from a thing that merely says something.
 */
const HEADER_ACTION =
  "rounded bg-accent px-2 py-0.5 text-[10px] text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]";

/**
 * How long the undo stays on offer after a Done that left this client.
 *
 * Bounded rather than sticky, because it is an *offer* and not a problem: the gesture is reversible
 * from the same button forever, so this strip only has to cover the seconds in which somebody
 * realises they hit the wrong session. Twelve seconds is the number the design's own argument
 * implies - long enough to read a word, notice it is the wrong one and act, short enough that it is
 * gone by the time the reader has moved on - and expiring matters more than the exact figure: a
 * permanent "Undo" beside a permanent toggle would be two controls for one verb.
 */
const UNDO_WINDOW_MS = 12_000;

/**
 * Why the Done button will not act, in the order the daemon refuses it.
 *
 * The same shape as `SessionPanel`'s `composerReason` and for the same reason: the daemon's refusals
 * are already written down (`refuse_observer`, then the running check), so this is the pane stating
 * them *before* the click rather than a second authorization check. `undefined` when there is
 * nothing to explain.
 *
 * **`running` only blocks the marking direction.** Clearing `done` on a running session is allowed
 * by design - it is the recovery path when a filed conversation gets awakened - so a reader looking
 * at a done session that started moving again is offered the way out rather than told to wait.
 *
 * A key resolved per call, not a `const`: a module-scope string would freeze whatever language was
 * loaded when this file was first imported.
 */
function setDoneReason(status: string | undefined, isObserver: boolean, done: boolean): string | undefined {
  if (isObserver) return translate("session.sessionHeader.doneObserver");
  if (!done && status === "running") return translate("session.sessionHeader.doneRunning");
  return undefined;
}

export function SessionHeader({ session }: { session: SessionSummary }) {
  const t = useT();
  const controller = useController();
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktree = useSessionState(useShallow((s) => {
    if (!session.worktreeId || !session.projectId) return undefined;
    return s.worktrees.get(session.projectId)?.find((w) => w.worktreeId === session.worktreeId);
  }));
  const [name, setName] = useState(session.name);
  useEffect(() => setName(session.name), [session.name]);

  /**
   * The reader's role on *this* session, derived exactly as `SessionPanel` derives it - presence
   * plus the id the daemon knows this client by - and defaulting to `collaborator`.
   *
   * The default is the honest one for a control that only *predicts* a refusal: a session with no
   * presence yet (nothing attached, a local daemon that sends none) would otherwise have every write
   * on it greyed out with a sentence about a role nobody assigned.
   */
  const viewers = useSessionState((s) => s.presence.get(session.sessionId));
  const userId = useSessionState(selectViewerUserId);
  const isObserver = (viewers?.find((v) => v.userId === userId)?.role ?? "collaborator") === "observer";
  const done = session.done === true;
  const doneReason = setDoneReason(session.status, isObserver, done);
  const doneReasonId = useId();
  /**
   * The value a delivered `session.setDone` asked for, while the undo for it is still on offer.
   *
   * Local rather than in the store, and deliberately **not** read back off `session.done`: the
   * summary does not change until the daemon answers, so a strip gated on the flag would appear
   * whenever *anyone* filed the session - including the other viewer whose click this reader had
   * nothing to do with - and would appear a round trip late for the person who actually pressed it.
   */
  const [undoable, setUndoable] = useState<boolean | undefined>(undefined);
  // A different session is a different offer. Dropped rather than carried, or clicking Undo after
  // switching tabs would un-file whatever is on screen now.
  useEffect(() => setUndoable(undefined), [session.sessionId]);
  useEffect(() => {
    if (undoable === undefined) return undefined;
    const timer = setTimeout(() => setUndoable(undefined), UNDO_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [undoable]);

  /**
   * Send the value, and offer its inverse if it left.
   *
   * The offer is gated on delivery for the one reason a toast can be actively misleading: a command
   * that never reached the daemon changed nothing, so "Marked done - Undo" beside it would invite a
   * click that un-does something that never happened. Non-delivery has its own surface already
   * (`SendFailureNotice`, written by the controller).
   */
  function setDone(next: boolean) {
    if (controller.setSessionDone(session.sessionId, next)) setUndoable(next);
  }

  function commitRename() {
    const next = name.trim();
    if (next.length === 0 || next === session.name) {
      setName(session.name);
      return;
    }
    controller.renameSession(session.sessionId, next);
  }

  const isVcs = !!project && project.vcs.capabilities.isolation !== "none" && !!worktree;

  return (
    <div className="flex items-center gap-2 px-3 py-1">
      <input
        aria-label={t("session.sessionHeader.nameAria")}
        className={`min-w-0 flex-1 bg-transparent text-sm font-medium focus:underline ${FOCUS_RING}`}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commitRename}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      {isVcs && worktree ? (
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {project.vcs.refKind} {worktree.ref}
        </span>
      ) : null}
      <span className="shrink-0 text-[10px] text-muted-foreground">{session.vendor}</span>
      {isVcs && worktree && project.vcs.capabilities.merge ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.mergeWorktree(worktree.worktreeId)}
        >
          {t("session.sessionHeader.merge")}
        </button>
      ) : null}
      {isVcs && worktree && !worktree.isPrimary ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.removeWorktree(worktree.worktreeId)}
        >
          {t("session.sessionHeader.discard")}
        </button>
      ) : null}
      {isVcs && worktree ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.openReview(worktree.worktreeId)}
        >
          {t("session.sessionHeader.openReview")}
        </button>
      ) : null}
      {/*
        The Done gesture, on the header rather than on the row.

        A per-row control would have to share a 3px hover gap with the rename pencil, and the header
        is where this session's other verbs already are. Unconditional, unlike the three above it:
        every conversation can be filed, where merging needs a worktree to merge.

        **Blocked with `aria-disabled`, not `disabled`**, which is `DraftAttachments`' idiom and the
        reason is the sentence: a real `disabled` leaves the tab order, so the explanation for why
        the button is dead would be reachable by hovering a pointer and by nothing else. This one
        still takes focus, still announces its reason through `aria-describedby`, and still does
        nothing when pressed.
      */}
      <button
        type="button"
        {...(doneReason === undefined ? {} : { title: doneReason, "aria-describedby": doneReasonId })}
        aria-disabled={doneReason !== undefined || undefined}
        className={cn(
          HEADER_ACTION,
          FOCUS_RING,
          "shrink-0",
          doneReason !== undefined && "cursor-default opacity-40 hover:bg-accent",
        )}
        onClick={() => {
          if (doneReason !== undefined) return;
          setDone(!done);
        }}
      >
        {done ? t("session.sessionHeader.notDone") : t("session.sessionHeader.done")}
      </button>
      {doneReason === undefined ? null : (
        <span id={doneReasonId} className="sr-only">
          {doneReason}
        </span>
      )}
      {/*
        Undo, not confirm (design D8). The action is reversible and a confirmation shown on every
        click stops being read, so the reversal is offered *after* rather than the decision demanded
        before.

        There is no toast system in this app - `SendFailureNotice` is the nearest thing and it is a
        per-session card the transcript renders - so this is the smallest honest version of one: an
        inline `role="status"` beside the control that caused it, which expires. Building a
        notification framework for one verb would have been the larger change by far.
      */}
      {undoable === undefined ? null : (
        <span role="status" className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
          {undoable ? t("session.sessionHeader.doneMarked") : t("session.sessionHeader.doneCleared")}
          <button
            type="button"
            className={cn(HEADER_ACTION, FOCUS_RING)}
            onClick={() => {
              // The inverse of what was asked for - which is why the value is remembered rather than
              // read off `session.done`, whose round trip may not have landed yet.
              controller.setSessionDone(session.sessionId, !undoable);
              // And the strip is spent. Re-arming it would put a second, oppositely worded offer
              // where the reader expects the row to go quiet, and the button itself already reverses
              // the gesture for as long as anybody wants.
              setUndoable(undefined);
            }}
          >
            {t("session.sessionHeader.undo")}
          </button>
        </span>
      )}
    </div>
  );
}
