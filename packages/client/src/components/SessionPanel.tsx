import { useCallback, useEffect } from "react";
import { Crown, Eye, Key } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptComposer, TranscriptRuntimeProvider, TranscriptThread } from "./transcript/Transcript.js";
import { PROMPT_SCOPE_ATTR, PermissionPrompt } from "./PermissionPrompt.js";
import { formatLease } from "./turn.js";
import { SessionHeader } from "./SessionHeader.js";
import { DiffSummary } from "./DiffSummary.js";
import { useController, useSessionState } from "../react/context.js";
import { selectLocalMachineId, selectViewerUserId } from "../store/context.js";
import type { SessionViewKind } from "../workbench/sessionEditorInput.js";

const NO_EVENTS: SessionEventMsg[] = [];

/**
 * Why the composer will not take input, in the order the reasons override each other.
 *
 * An ended session is the stronger fact: an observer looking at one cannot send for either reason,
 * and "the session is over" is the one that tells them not to go looking for a role change.
 * `undefined` when there is nothing to explain - a sendable composer needs no note.
 */
function composerReason(status: string | undefined, isObserver: boolean): string | undefined {
  if (status !== "running") return "This session is no longer running, so it accepts no more input.";
  if (isObserver) return "You are an observer in this session. An owner can make you a collaborator if you need to send.";
  return undefined;
}


/**
 * `onOpenView` is injected rather than imported: `panes.tsx` imports this
 * component, so reaching back into it for `openSessionEditor` would be a cycle.
 * Same reason `setSessionLabelSource` pushes the store into `panes.tsx`.
 */
export function SessionPanel({
  sessionId,
  kind = "chat",
  onOpenView,
}: {
  sessionId: string;
  kind?: SessionViewKind;
  onOpenView?: (kind: SessionViewKind) => void;
}) {
  const controller = useController();
  const session = useSessionState((s) => s.sessions.get(sessionId));
  const project = useSessionState((s) => (session?.projectId ? s.projects.get(session.projectId) : undefined));
  // `?? NO_EVENTS`, not `?? []`: the transcript runtime memoizes conversion on this array's
  // identity, and a fresh literal per render would rebuild the runtime adapter every render.
  const events = useSessionState((s) => s.transcripts.get(sessionId)) ?? NO_EVENTS;
  const status = useSessionState((s) => s.sessions.get(sessionId)?.status);
  const readOnly = useSessionState((s) => s.sessions.get(sessionId)?.class === "human-started");
  const viewers = useSessionState((s) => s.presence.get(sessionId)) ?? [];
  const connection = useSessionState((s) => s.connection);
  // The one command of this session's that never left the client, if there is one. Kept out of the
  // transcript deliberately: it is not something the agent said, and a synthetic transcript line
  // would be indistinguishable from one after a reload.
  const sendFailure = useSessionState((s) => s.sendFailures.get(sessionId));
  const setSendFailure = useSessionState((s) => s.setSendFailure);
  // The id the daemon knows this client by, so presence, the turn lock and the transcript all
  // agree on who "I" am. In a relay context that is the relay account, not the per-install local
  // id - which is what `client.hello` announces there, and what a shared session stamps a turn
  // with. It collapses to the local id whenever there is no relay account.
  const userId = useSessionState(selectViewerUserId);
  const myUserId = userId;
  /**
   * Whose the *unattributed* turns are.
   *
   * A mirrored transcript records no identity for the person who typed, so its human turns arrive
   * with no author (`adapter/src/mirror/transcript.ts`). On this machine that person is the reader
   * - `human-started` means somebody ran `claude`/`codex` in a terminal, and `machineId` says
   * which machine's terminal. Mirrored from elsewhere, it is somebody else's and stays on the left.
   * Machine ids are compared case-insensitively, matching how they are folded into `cadre://`
   * authorities everywhere else. A local machine the client cannot name (`undefined`) claims
   * nothing: an unknown machine must never match, or the guess it stands in for would be the
   * thing deciding whose words these are.
   */
  const localMachineId = useSessionState(selectLocalMachineId);
  const typedHere =
    session?.class === "human-started" &&
    localMachineId !== undefined &&
    session.machineId.toLowerCase() === localMachineId.toLowerCase();
  const myRole = viewers.find((v) => v.userId === myUserId)?.role ?? "collaborator";
  const amOwner = myRole === "owner";
  const isObserver = myRole === "observer";
  const turn = useSessionState((s) => s.turns.get(sessionId));
  const holder = turn?.holder ?? null;
  const iHoldIt = holder?.userId === userId;
  const holderText = holder ? (iHoldIt ? "You hold the keyboard" : `${holder.name} holds the keyboard`) : "";
  const leaseSuffix = holder && turn?.expiresAt ? ` - lease until ${formatLease(turn.expiresAt)}` : "";
  const canDiff = !!(session?.worktreeId && project?.vcs.capabilities.fileStatus);

  const resolvedIds = new Set(
    events
      .filter((e) => e.event.kind === "approval_resolved")
      .map((e) => String((e.event.data as { requestId?: string }).requestId ?? "")),
  );
  const requests = events.filter((e) => e.event.kind === "permission_request");
  // Prefer the latest still-unresolved request; fall back to the most recent request so
  // its decided badge stays visible. Picking the first match would stick on an already-
  // decided prompt and hide a later one (deferred-followups, 3c).
  const pending =
    [...requests].reverse().find((e) => !resolvedIds.has(String((e.event.data as { requestId?: string }).requestId ?? ""))) ??
    requests.at(-1);
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };
  const requestId = String(pendingData.requestId ?? "");
  const resolvedEvent = events.find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
  const resolution = resolvedEvent
    ? (() => {
        const d = resolvedEvent.event.data as { name?: string; userId?: string; decision: "allow" | "deny" };
        return { name: String(d.name ?? d.userId ?? "?"), decision: d.decision };
      })()
    : undefined;

  /**
   * Only attach a session the daemon has told us about.
   *
   * Attaching unconditionally meant a panel for a session the daemon no longer knows asked for it
   * anyway and got `unknown session <id>` back, which landed in the transcript as a red line that
   * never went away and explained nothing. That is reachable in normal use: mirrored sessions leave
   * the listing once they fall outside the freshness window or off the end of the LRU, while a panel
   * for one stays open.
   *
   * Waiting for the session to appear also means the attach cannot race the connection: at boot the
   * list arrives over the socket, so by the time there is a session to attach to, the socket is open.
   */
  const known = session !== undefined;
  // Stable across renders so the runtime adapter (and with it assistant-ui's conversion cache)
  // is not rebuilt on every store update.
  const sendInput = useCallback((text: string) => controller.sendInput(sessionId, text), [controller, sessionId]);
  useEffect(() => {
    if (!known) return;
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId, known]);

  // Connected, and the daemon still does not list it: the session is gone rather than slow to
  // arrive. Say that, and offer the only useful action, instead of leaving an empty panel.
  if (!known && connection === "connected") {
    return (
      <div
        aria-label="session unavailable"
        className="flex h-full min-w-0 flex-col items-center justify-center gap-3 bg-background px-6 text-center"
      >
        <p className="text-sm text-foreground">This session is no longer available.</p>
        <p className="max-w-md text-xs text-muted-foreground">
          The daemon no longer lists it. Mirrored sessions drop out once they fall outside the
          freshness window, and a session that ended is not kept forever. Close this tab to dismiss
          it.
        </p>
      </div>
    );
  }

  /**
   * A diff tab renders only the diff.
   *
   * Deliberately no composer and no approval prompt: those belong to the
   * transcript tab. A composer here would attribute its draft - and its dirty
   * flag, which `setSessionDirty` routes to the chat input - to a different
   * editor, so closing this tab could discard a draft with no warning.
   *
   * It also never falls back to the transcript. Rendering one under a tab
   * labelled "(diff)" is the kind of silent mismatch this codebase keeps paying
   * for; it says so instead, and offers the way back.
   */
  if (kind === "diff") {
    return (
      <div className="flex h-full min-w-0 flex-col bg-background">
        {session ? <SessionHeader session={session} /> : null}
        {onOpenView ? (
          <div className="flex gap-1 border-b border-border px-3 py-0.5 text-[10px]">
            <button type="button" className="rounded px-2 hover:bg-accent" onClick={() => onOpenView("chat")}>
              Open transcript
            </button>
          </div>
        ) : null}
        {canDiff && session?.worktreeId ? (
          <DiffSummary worktreeId={session.worktreeId} />
        ) : (
          <div
            aria-label="diff unavailable"
            className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          >
            <p className="text-sm text-foreground">No diff for this session.</p>
            <p className="max-w-md text-xs text-muted-foreground">
              A diff needs a worktree and a version control system that reports file status. Open the
              transcript instead.
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    /*
      `data-session-panel` is the scope `PermissionPrompt` will take focus within, and no wider: a
      pending request in *this* pane must not pull focus out of the composer of another one.
    */
    <div {...{ [PROMPT_SCOPE_ATTR]: sessionId }} className="flex h-full min-w-0 flex-col bg-background">
      {session ? <SessionHeader session={session} /> : null}
      {canDiff && onOpenView ? (
        <div className="flex gap-1 border-b border-border px-3 py-0.5 text-[10px]">
          {/* Its own tab rather than a toggle, so the diff can sit beside the transcript. */}
          <button type="button" className="rounded px-2 hover:bg-accent" onClick={() => onOpenView("diff")}>
            Open diff
          </button>
        </div>
      ) : null}
      {/*
        `role="status"`: who else is in the session changes without the reader doing anything, and a
        silent change is how you come to be typing in front of an audience you were never told about.
        Polite, so it never interrupts.
      */}
      {viewers.length > 0 ? (
        <div
          role="status"
          aria-label="viewers"
          className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground"
        >
          <span>Viewing:</span>
          {viewers.map((v) => {
            const role = v.role ?? "collaborator";
            return (
              <span key={v.userId} className="inline-flex items-center gap-1">
                <span
                  title={`${v.name} - ${role}`}
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium text-foreground"
                >
                  {v.name.slice(0, 2).toUpperCase()}
                </span>
                {role === "owner" ? <Crown className="h-3 w-3" aria-label="owner" /> : role === "observer" ? <Eye className="h-3 w-3" aria-label="observer" /> : null}
                {v.verified === true ? (
                  <span aria-label="verified" title="relay-verified" className="text-[10px] text-ok">
                    {"\u2713"}
                  </span>
                ) : null}
                {amOwner && v.userId !== myUserId ? (
                  <select
                    aria-label={`role for ${v.name}`}
                    className="rounded border border-border bg-background px-1 text-[10px]"
                    value={role}
                    onChange={(e) =>
                      controller.grantRole(sessionId, v.userId, e.target.value as "owner" | "collaborator" | "observer")
                    }
                  >
                    <option value="owner">owner</option>
                    <option value="collaborator">collaborator</option>
                    <option value="observer">observer</option>
                  </select>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}
      {/*
        The turn lock decides whether typing will do anything at all, and it is taken and released by
        *other people*. A change here that is not announced leaves a reader composing into a session
        somebody else now holds - so it is a status region too.
      */}
      {!readOnly && status === "running" ? (
        <div
          role="status"
          aria-label="keyboard"
          className="flex items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground"
        >
          {holder ? (
            <span><Key className="inline h-3 w-3" aria-hidden /> {holderText}{leaseSuffix}</span>
          ) : (
            <span><Key className="inline h-3 w-3" aria-hidden /> Keyboard free</span>
          )}
          {iHoldIt ? (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.releaseTurn(sessionId)}
            >
              Release
            </button>
          ) : (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.acquireTurn(sessionId)}
            >
              Take the keyboard
            </button>
          )}
        </div>
      ) : null}
      {/*
        The runtime provider wraps transcript *and* composer because assistant-ui's composer state
        lives in the same runtime as the messages. It renders no DOM of its own, so the flex column
        above is unaffected. `PermissionPrompt` sits inside it only for layout order - approvals
        never touch the runtime (spec §8.2).
      */}
      <TranscriptRuntimeProvider
        events={events}
        sessionId={sessionId}
        onSend={sendInput}
        disabled={status !== "running" || isObserver}
        viewerUserId={userId}
        ownsUnattributed={typedHere}
      >
        <TranscriptThread />
        {pending?.event.kind === "permission_request" ? (
          resolution ? (
            <PermissionPrompt
              requestId={requestId}
              tool={String(pendingData.tool ?? "tool")}
              onDecide={() => {}}
              resolution={resolution}
            />
          ) : status !== "running" ? (
            <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              Session ended - decision no longer applicable.
            </div>
          ) : readOnly ? (
            <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              Read-only mirror - permission decisions are made where this session was started.
            </div>
          ) : isObserver ? (
            <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              Observer role - approvals are made by collaborators or the owner.
            </div>
          ) : (
            <PermissionPrompt
              requestId={requestId}
              tool={String(pendingData.tool ?? "tool")}
              onDecide={(rid, decision) => controller.decide(sessionId, rid, decision)}
            />
          )
        ) : null}
        {/*
          Above the composer, not in the transcript: what the user typed is *still theirs*, and the
          only copy of it left is this notice - assistant-ui clears the composer on submit.
        */}
        {sendFailure ? (
          <div
            role="alert"
            aria-label="message not sent"
            className="m-2 rounded-md border border-destructive/50 px-3 py-2 text-sm"
          >
            <div className="flex items-start gap-2">
              <p className="min-w-0 flex-1 text-destructive">
                {sendFailure.what} - there is no connection to the daemon. Reconnect and send it again.
              </p>
              <button
                type="button"
                className="shrink-0 rounded border border-border px-2 py-0.5 text-[10px] hover:bg-accent"
                onClick={() => setSendFailure(sessionId)}
              >
                Dismiss
              </button>
            </div>
            {sendFailure.draft ? (
              <p className="mt-1 whitespace-pre-wrap break-words rounded bg-muted px-2 py-1 text-xs text-foreground">
                {sendFailure.draft}
              </p>
            ) : null}
          </div>
        ) : null}
        {readOnly && status === "running" ? (
          <div className="m-2 rounded-md border border-border px-3 py-2">
            <button
              type="button"
              className="h-control rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
              onClick={() => controller.takeover(sessionId)}
            >
              Take over (resume as writable session)
            </button>
            <p className="px-1 pt-1 text-xs text-muted-foreground">
              Only take over if the terminal session is idle or closed.
            </p>
          </div>
        ) : (
          /*
            The composer's disabled state used to be conveyed by `disabled:opacity-50` and nothing
            else - no text, and this prop was never passed outside the tests - so a user faced a
            field that would not accept typing and no way to find out why. Both reasons are
            enforceable elsewhere (`disabled` above), so this only has to *say* which one applies.
          */
          <TranscriptComposer reason={composerReason(status, isObserver)} />
        )}
      </TranscriptRuntimeProvider>
    </div>
  );
}
